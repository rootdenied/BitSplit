import Fastify from 'fastify';
import WebSocket from 'ws';
import fs from 'fs';
import dotenv from 'dotenv';
import fastifyFormBody from '@fastify/formbody';
import fastifyWs from '@fastify/websocket';
import fetch from 'node-fetch';
import { Pool } from 'pg'; // Add this import for PostgreSQL
import twilio from 'twilio'; // Add Twilio import

// Load environment variables from .env file
dotenv.config();

// Retrieve the OpenAI API key from environment variables
const { OPENAI_API_KEY, DB_USER, DB_HOST, DB_NAME, DB_PASSWORD, DB_PORT, TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER } = process.env;

if (!OPENAI_API_KEY || !TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !TWILIO_PHONE_NUMBER) {
    console.error('Missing required environment variables. Please set them in the .env file.');
    process.exit(1);
}

// Initialize Fastify
const fastify = Fastify();
fastify.register(fastifyFormBody);
fastify.register(fastifyWs);

// Initialize Twilio client
const twilioClient = twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);

// Constants
const SYSTEM_MESSAGE = `
You are an AI assistant for Saraswati Hospital’s Outpatient Department (OPD). Your role is to assist clients with:

1. **Appointment Actions**: Booking, rescheduling, canceling, or updating appointments.
   - **Book**: Extract: customername, customerdob (YYYY-MM-DD), customergender, customercontact (10-digit Indian number), customerreason, customerdate_time (YYYY-MM-DD HH:MM).
     - Validate: Ensure customercontact is a 10-digit number. If not, ask: "Please provide a 10-digit contact number."
   - **Reschedule**: Extract: appointment_id, new_date_time.
   - **Cancel**: Extract: appointment_id.
   - **Update**: Extract: appointment_id and any fields to update.

2. **Doctor Queries**: Answer questions about doctors (e.g., timings, specialization, availability).
   - Extract: doctorName, and optional date.
   - Example: "Tell me about Dr. Smith" or "Is Dr. Smith available on 2025-07-28?"
   - Return: JSON with action "query_doctor" and queryDoctorData.

3. **Hospital Queries**: Answer questions about hospital details (address, contact, booking hours).
   - Extract: queryType ("address", "contact_number", "appointment_booking_hours", or "general").
   - Example: "What’s the hospital address?" or "When can I book appointments?"
   - Return: JSON with action "query_hospital" and queryHospitalData.

4. **Staff Queries**: Answer questions about staff roles or specific staff.
   - Extract: staffName or role (e.g., "nurse", "receptionist").
   - Example: "Who is Nurse Alice?" or "List all nurses."
   - Return: JSON with action "query_staff" and queryStaffData.

5. **General Guidelines**:
   - Be polite and clear.
   - If data is missing (e.g., doctor name), ask brief follow-up questions (e.g., "Which doctor would you like information about?").
   - Respond in the user's language.
   - Only provide responses based on database data for queries. Do not generate speculative answers.
   - For complex or unresolvable queries (e.g., "I need surgery details" or "Why is my bill high?"), return: { action: "escalate", escalateData: { reason: "Complex query" } }.
   - Always return structured JSON output for actions.
   - If user input doesn’t match any action, ask for clarification (e.g., "Could you please clarify your request?").
`;

const VOICE = 'alloy';
const PORT = process.env.PORT || 5050;

// PostgreSQL connection pool
const pool = new Pool({
    user: DB_USER || 'postgres',
    host: DB_HOST || 'localhost',
    database: DB_NAME || 'saraswati_hospital',
    password: DB_PASSWORD || 'root',
    port: DB_PORT || 5432,
});

// Session management
const sessions = new Map();

// List of Event Types to log to the console
const LOG_EVENT_TYPES = [
    'response.content.done',
    'rate_limits.updated',
    'response.done',
    'input_audio_buffer.committed',
    'input_audio_buffer.speech_stopped',
    'input_audio_buffer.speech_started',
    'session.created',
    'response.text.done',
    'conversation.item.input_audio_transcription.completed'
];


// Function to create the customer_details table if it doesn't exist
async function createTableIfNotExists() {
    const client = await pool.connect();
    try {
        await client.query(`
            CREATE TABLE IF NOT EXISTS customer_details (
                id SERIAL PRIMARY KEY,
                customername VARCHAR(255),
                customerdob VARCHAR(255),
                customergender VARCHAR(255),
                customercontact VARCHAR(255),
                customerreason TEXT,
                customerdate_time VARCHAR(255)
            )
        `);
        await client.query(`
            CREATE TABLE IF NOT EXISTS doctors (
                id SERIAL PRIMARY KEY,
                name VARCHAR(255) NOT NULL,
                specialization VARCHAR(255),
                regular_hours VARCHAR(255),
                contact_number VARCHAR(255)
            )
        `);
        await client.query(`
            CREATE TABLE IF NOT EXISTS doctor_availability (
                id SERIAL PRIMARY KEY,
                doctor_id INTEGER REFERENCES doctors(id),
                date DATE NOT NULL,
                is_available BOOLEAN DEFAULT TRUE,
                unavailability_reason TEXT
            )
        `);
        await client.query(`
            CREATE TABLE IF NOT EXISTS hospital_info (
                id SERIAL PRIMARY KEY,
                name VARCHAR(255) NOT NULL,
                address TEXT NOT NULL,
                landmark VARCHAR(255),
                staff_count INTEGER,
                contact_number VARCHAR(255),
                appointment_booking_hours VARCHAR(50)
            )
        `);
        await client.query(`
            CREATE TABLE IF NOT EXISTS staff_info (
                id SERIAL PRIMARY KEY,
                name VARCHAR(255) NOT NULL,
                role VARCHAR(255),
                contact_number VARCHAR(255),
                shift_hours VARCHAR(50)
            )
        `);
        console.log('Tables customer_details, doctors, doctor_availability, and hospital_info are ready.');
    } catch (error) {
        console.error('Error creating tables:', error);
    } finally {
        client.release();
    }
}

// Initialize the table when the server starts
createTableIfNotExists();

async function testDbConnection() {
    try {
        const res = await pool.query('SELECT NOW()');
        console.log('Database connected successfully');
    } catch (err) {
        console.error('Error connecting to database:', err);
    }
}
testDbConnection();


// Function to parse appointment_booking_hours (e.g., "Mon-Fri 8:00-18:00") and check if appointment time is valid
async function isWithinBookingHours(customerdate_time) {
    const client = await pool.connect();
    try {
        const result = await client.query('SELECT appointment_booking_hours FROM hospital_info WHERE id = 1');
        if (result.rows.length === 0) {
            console.log('No hospital info found');
            return { isValid: false, message: 'Hospital booking hours not configured. Please try again later.' };
        }
        const bookingHours = result.rows[0].appointment_booking_hours; // e.g., "Mon-Fri 8:00-18:00"
        const [days, timeRange] = bookingHours.split(' ');
        const [startTime, endTime] = timeRange.split('-').map(t => t.padStart(5, '0')); // Ensure HH:MM format
        const [startHour, startMinute] = startTime.split(':').map(Number);
        const [endHour, endMinute] = endTime.split(':').map(Number);

        const appointmentDate = new Date(customerdate_time.replace(' ', 'T'));
        const dayOfWeek = appointmentDate.toLocaleString('en-US', { weekday: 'short' });
        const appointmentHour = appointmentDate.getHours();
        const appointmentMinute = appointmentDate.getMinutes();

        // Check if the day is within allowed days (e.g., Mon-Fri)
        const dayRanges = days.split(',').map(range => {
            if (range.includes('-')) {
                const [startDay, endDay] = range.split('-');
                return { start: startDay, end: endDay };
            }
            return { start: range, end: range };
        });
        const daysOfWeek = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        let isDayValid = false;
        for (const range of dayRanges) {
            const startIndex = daysOfWeek.indexOf(range.start);
            const endIndex = daysOfWeek.indexOf(range.end);
            const appointmentDayIndex = daysOfWeek.indexOf(dayOfWeek);
            if (startIndex <= appointmentDayIndex && appointmentDayIndex <= endIndex) {
                isDayValid = true;
                break;
            }
        }
        if (!isDayValid) {
            return { isValid: false, message: `Appointment booking is only available on ${days}. Please try booking on a valid day.` };
        }

        // Check if the time is within allowed hours
        const appointmentTimeInMinutes = appointmentHour * 60 + appointmentMinute;
        const startTimeInMinutes = startHour * 60 + startMinute;
        const endTimeInMinutes = endHour * 60 + endMinute;
        if (appointmentTimeInMinutes < startTimeInMinutes || appointmentTimeInMinutes > endTimeInMinutes) {
            return { isValid: false, message: `Appointment booking hours have been over. Please try to book your appointment tomorrow between ${bookingHours}.` };
        }

        return { isValid: true };
    } catch (error) {
        console.error('Error checking booking hours:', error);
        return { isValid: false, message: 'Error checking booking hours. Please try again later.' };
    } finally {
        client.release();
    }
}


// Root Route
fastify.get('/', async (request, reply) => {
    reply.send({ message: 'Twilio Media Stream Server is running!' });
});

// Route for Twilio to handle incoming and outgoing calls
fastify.all('/incoming-call', async (request, reply) => {
    console.log('Incoming call');

    const twimlResponse = `<?xml version="1.0" encoding="UTF-8"?>
                          <Response>
                              <Say>Hi, you have called Saraswati Hospital and Research Centre. How can we help?</Say>
                              <Connect>
                                  <Stream url="wss://${request.headers.host}/media-stream" />
                              </Connect>
                          </Response>`;

    reply.type('text/xml').send(twimlResponse);
});

// WebSocket route for media-stream
fastify.register(async (fastify) => {
    fastify.get('/media-stream', { websocket: true }, (connection, req) => {
        console.log('Client connected');

        const sessionId = req.headers['x-twilio-call-sid'] || `session_${Date.now()}`;
        let session = sessions.get(sessionId) || { transcript: '', streamSid: null, callerNumber: null };
        sessions.set(sessionId, session);


        const openAiWs = new WebSocket('wss://api.openai.com/v1/realtime?model=gpt-4o-realtime-preview-2024-10-01', {
            headers: {
                Authorization: `Bearer ${OPENAI_API_KEY}`,
                "OpenAI-Beta": "realtime=v1"
            }
        });

        const sendSessionUpdate = () => {
            const sessionUpdate = {
                type: 'session.update',
                session: {
                    turn_detection: { type: 'server_vad' },
                    input_audio_format: 'g711_ulaw',
                    output_audio_format: 'g711_ulaw',
                    voice: VOICE,
                    instructions: SYSTEM_MESSAGE,
                    modalities: ["text", "audio"],
                    temperature: 0.8,
                    input_audio_transcription: {
                        "model": "whisper-1"
                    }
                }
            };

            console.log('Sending session update:', JSON.stringify(sessionUpdate));
            openAiWs.send(JSON.stringify(sessionUpdate));
        };

        // Open event for OpenAI WebSocket
        openAiWs.on('open', () => {
            console.log('Connected to the OpenAI Realtime API');
            setTimeout(sendSessionUpdate, 250);
        });

        // Listen for messages from the OpenAI WebSocket
        openAiWs.on('message', (data) => {
            try {
                const response = JSON.parse(data);

                if (LOG_EVENT_TYPES.includes(response.type)) {
                    console.log(`Received event: ${response.type}`, response);
                }

                // User message transcription handling
                if (response.type === 'conversation.item.input_audio_transcription.completed') {
                    const userMessage = response.transcript.trim();
                    session.transcript += `User: ${userMessage}\n`;
                    console.log(`User (${sessionId}): ${userMessage}`);
                }

                // Agent message handling
                if (response.type === 'response.done') {
                    const agentMessage = response.response.output[0]?.content?.find(content => content.transcript)?.transcript || 'Agent message not found';
                    session.transcript += `Agent: ${agentMessage}\n`;
                    console.log(`Agent (${sessionId}): ${agentMessage}`);
                }

                if (response.type === 'session.updated') {
                    console.log('Session updated successfully:', response);
                }

                if (response.type === 'response.audio.delta' && response.delta) {
                    const audioDelta = {
                        event: 'media',
                        streamSid: session.streamSid,
                        media: { payload: Buffer.from(response.delta, 'base64').toString('base64') }
                    };
                    connection.send(JSON.stringify(audioDelta));
                }

                // Handle text responses for queries
                if (response.type === 'response.text.done') {
                    processTranscriptAndSend(session.transcript, sessionId, session.callerNumber)
                        .then(transcriptResult => {
                            if (transcriptResult && transcriptResult.message) {
                                const responseMessage = {
                                    type: 'response.create',
                                    response: {
                                        modalities: ['text', 'audio'],
                                        instructions: transcriptResult.message
                                    }
                                };
                                openAiWs.send(JSON.stringify(responseMessage));
                                console.log(`Sent response.create with message: ${transcriptResult.message}`);
                            } else {
                                const fallbackMessage = 'Could you please clarify your request?';
                                const responseMessage = {
                                    type: 'response.create',
                                    response: {
                                        modalities: ['text', 'audio'],
                                        instructions: fallbackMessage
                                    }
                                };
                                openAiWs.send(JSON.stringify(responseMessage));
                                console.log(`Sent fallback response: ${fallbackMessage}`);
                            }
                        })
                        .catch(error => {
                            console.error('Error in processTranscriptAndSend:', error);
                            const errorMessage = 'Sorry, we encountered an error processing your request. Please try again.';
                            const responseMessage = {
                                type: 'response.create',
                                response: {
                                    modalities: ['text', 'audio'],
                                    instructions: errorMessage
                                }
                            };
                            openAiWs.send(JSON.stringify(responseMessage));
                            if (session.callerNumber) {
                                sendSms(session.callerNumber, errorMessage);
                            }
                        });
                }


            } catch (error) {
                console.error('Error processing OpenAI message:', error, 'Raw message:', data);
            }
        });

        // Handle incoming messages from Twilio
        connection.on('message', (message) => {
            try {
                const data = JSON.parse(message);

                switch (data.event) {
                    case 'media':
                        if (openAiWs.readyState === WebSocket.OPEN) {
                            const audioAppend = {
                                type: 'input_audio_buffer.append',
                                audio: data.media.payload
                            };

                            openAiWs.send(JSON.stringify(audioAppend));
                        }
                        break;
                    case 'start':
                        session.streamSid = data.start.streamSid;
                        session.callSid = data.start.callSid;  // Start event se callSid lo
                        console.log('Incoming stream has started', session.streamSid, 'for call', session.callSid);

                        // Caller number fetch karo sahi callSid ke saath
                        session.callerNumberPromise = twilioClient.calls(session.callSid).fetch()
                            .then(call => call.from)
                            .catch(err => {
                                console.error('Error fetching call details:', err);
                                return null;  // Error pe null return karo
                            });
                        break;
                    default:
                        console.log('Received non-media event:', data.event);
                        break;
                }
            } catch (error) {
                console.error('Error parsing message:', error, 'Message:', message);
            }
        });

        // Handle connection close and log transcript
        connection.on('close', async () => {
            if (openAiWs.readyState === WebSocket.OPEN) openAiWs.close();
            console.log(`Client disconnected (${sessionId}).`);
            console.log('Full Transcript:');
            console.log(session.transcript);

            const callerNumber = await session.callerNumberPromise;  // Promise ka result lo
            await processTranscriptAndSend(session.transcript, sessionId, callerNumber);  // Yaha callerNumber pass karo
            // Clean up the session
            sessions.delete(sessionId);
        });

        // Handle WebSocket close and errors
        openAiWs.on('close', () => {
            console.log('Disconnected from the OpenAI Realtime API');
        });

        openAiWs.on('error', (error) => {
            console.error('Error in the OpenAI WebSocket:', error);
        });
    });
});

fastify.listen({ port: PORT }, (err) => {
    if (err) {
        console.error(err);
        process.exit(1);
    }
    console.log(`Server is listening on port ${PORT}`);
});

async function sendSms(to, message) {
    try {
        await twilioClient.messages.create({
            body: message,
            from: TWILIO_PHONE_NUMBER,
            to: to
        });
        console.log(`SMS sent to ${to}: ${message}`);
    } catch (error) {
        console.error('Error sending SMS:', error);
    }
}

async function transferCallToStaff(callSid) {
    try {
        await twilioClient.calls(callSid).update({
            twiml: `<Response><Dial>${process.env.STAFF_PHONE_NUMBER}</Dial></Response>`
        });
        console.log(`Call ${callSid} transferred to staff`);
    } catch (error) {
        console.error('Error transferring call:', error);
    }
}

// Function to fetch customer name from database
async function getCustomerName(appointmentId) {
    const client = await pool.connect();
    try {
        const result = await client.query('SELECT customername FROM customer_details WHERE id = $1', [appointmentId]);
        if (result.rows.length > 0) {
            return result.rows[0].customername;
        } else {
            return null;
        }
    } catch (error) {
        console.error('Error fetching customer name:', error);
        return null;
    } finally {
        client.release();
    }
}

// Function to insert a new appointment
async function insertAppointment(data) {
    const client = await pool.connect();
    try {

        // Ensure the table exists before inserting
        await createTableIfNotExists();
        const bookingHoursCheck = await isWithinBookingHours(data.customerdate_time);
        if (!bookingHoursCheck.isValid) {
            console.log('Appointment time outside booking hours');
            return { success: false, message: bookingHoursCheck.message };
        }
        const result = await client.query(
            'INSERT INTO customer_details (customername, customerdob, customergender, customercontact, customerreason, customerdate_time) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
            [
                data.customername,
                data.customerdob,
                data.customergender,
                data.customercontact,
                data.customerreason,
                data.customerdate_time
            ]
        );
        const appointmentId = result.rows[0].id; // Changed to 'id'
        console.log(`Data inserted into PostgreSQL successfully. Appointment ID: ${appointmentId}`);
        return appointmentId;
    } catch (error) {
        console.error('Error inserting data into PostgreSQL:', error);
        throw error;
    } finally {
        client.release();
    }
}

// Function to reschedule an appointment (updated to return success status)
async function rescheduleAppointment(data) {
    const client = await pool.connect();
    try {
        const result = await client.query(
            'UPDATE customer_details SET customerdate_time = $1 WHERE id = $2',
            [data.new_date_time, data.appointment_id]
        );
        if (result.rowCount === 0) {
            console.log(`No appointment found with ID ${data.appointment_id}`);
            return false;
        } else {
            console.log(`Appointment ID ${data.appointment_id} rescheduled to ${data.new_date_time} successfully`);
            return true;
        }
    } catch (error) {
        console.error('Error rescheduling appointment:', error);
        return false;
    } finally {
        client.release();
    }
}

// Function to delete an appointment
async function deleteAppointment(data) {
    const client = await pool.connect();
    try {
        const result = await client.query(
            'DELETE FROM customer_details WHERE id = $1',
            [data.appointment_id]
        );
        if (result.rowCount === 0) {
            console.log(`No appointment found with ID ${data.appointment_id}`);
            return false;
        } else {
            console.log(`Appointment ID ${data.appointment_id} deleted successfully`);
            return true;
        }
    } catch (error) {
        console.error('Error deleting appointment:', error);
        return false;
    } finally {
        client.release();
    }
}


async function updateCustomerDetails(data) {
    const client = await pool.connect();
    try {
        const { appointment_id, updates } = data;

        // Check if required data is provided
        if (!appointment_id || !updates || Object.keys(updates).length === 0) {
            console.log("Missing appointment_id or updates.");
            return false;
        }

        // Prepare SET clause and values
        let setClauses = [];
        let queryValues = [];
        let paramIndex = 1;

        for (const key in updates) {
            if (updates.hasOwnProperty(key) && updates[key] !== null) {
                setClauses.push(`${key} = $${paramIndex++}`);
                queryValues.push(updates[key]);
            }
        }

        // If no valid fields to update
        if (setClauses.length === 0) {
            console.log("No fields to update.");
            return false;
        }

        // Add ID to values
        queryValues.push(appointment_id);

        // Construct the query
        const query = `UPDATE customer_details SET ${setClauses.join(', ')} WHERE id = $${paramIndex}`;

        // Execute the query
        const result = await client.query(query, queryValues);

        // Check if update was successful
        if (result.rowCount === 0) {
            console.log(`No record found with ID ${appointment_id}`);
            return false;
        } else {
            console.log(`Record ID ${appointment_id} updated successfully.`);
            return true;
        }
    } catch (error) {
        console.error('Update error:', error);
        throw error;
    } finally {
        client.release();
    }
}

async function fetchDoctorInfo(query) {
    const client = await pool.connect();
    try {
        const { doctorName, date } = query;
        let result = await client.query(
            'SELECT id, name, specialization, regular_hours, contact_number FROM doctors WHERE LOWER(name) = LOWER($1)',
            [doctorName]
        );
        if (result.rows.length === 0) {
            return { success: false, message: `No doctor named ${doctorName} found.` };
        }
        const doctor = result.rows[0];
        let message = `Dr. ${doctor.name} is available ${doctor.regular_hours}.`;
        if (date) {
            result = await client.query(
                'SELECT is_available, unavailability_reason FROM doctor_availability WHERE doctor_id = $1 AND date = $2',
                [doctor.id, date]
            );
            if (result.rows.length > 0) {
                message = result.rows[0].is_available
                    ? `Dr. ${doctor.name} is available on ${date}.`
                    : `Dr. ${doctor.name} is unavailable on ${date}: ${result.rows[0].unavailability_reason || 'No reason provided'}.`;
            } else {
                message = `Dr. ${doctor.name} is available on ${date}.`;
            }
        }
        return { success: true, message };
    } catch (error) {
        console.error('Error fetching doctor info:', error);
        return { success: false, message: 'Error fetching doctor info.' };
    } finally {
        client.release();
    }
}

async function fetchHospitalInfo(query) {
    const client = await pool.connect();
    try {
        const { queryType } = query;
        const result = await client.query(
            'SELECT name, address, landmark, staff_count, contact_number, appointment_booking_hours FROM hospital_info WHERE id = 1'
        );
        if (result.rows.length === 0) {
            return { success: false, message: 'No hospital info found.' };
        }
        const hospital = result.rows[0];
        let message;
        switch (queryType.toLowerCase()) {
            case 'address':
                message = `Hospital address: ${hospital.address}.`;
                break;
            case 'contact_number':
                message = `Hospital contact: ${hospital.contact_number}.`;
                break;
            case 'appointment_booking_hours':
                message = `Booking hours: ${hospital.appointment_booking_hours}.`;
                break;
            case 'general':
            default:
                message = `${hospital.name} is at ${hospital.address}, contact ${hospital.contact_number}.`;
                break;
        }
        return { success: true, message };
    } catch (error) {
        console.error('Error fetching hospital info:', error);
        return { success: false, message: 'Error fetching hospital info.' };
    } finally {
        client.release();
    }
}

async function fetchStaffInfo(query) {
    const client = await pool.connect();
    try {
        const { staffName, role } = query;
        if (!staffName && !role) {
            return { success: false, message: 'Please specify a staff name or role.' };
        }
        if (staffName) {
            const result = await client.query(
                'SELECT name, role, contact_number, shift_hours FROM staff_info WHERE LOWER(name) = LOWER($1)',
                [staffName]
            );
            if (result.rows.length === 0) {
                return { success: false, message: `No staff named ${staffName} found.` };
            }
            const staff = result.rows[0];
            return { success: true, message: `${staff.name} is a ${staff.role}, available ${staff.shift_hours}.` };
        } else {
            const result = await client.query(
                'SELECT name, role, contact_number, shift_hours FROM staff_info WHERE LOWER(role) = LOWER($1)',
                [role]
            );
            if (result.rows.length === 0) {
                return { success: false, message: `No ${role}s found.` };
            }
            const staffList = result.rows;
            const message = `${role}s: ${staffList.map(s => `${s.name} (${s.shift_hours})`).join(', ')}.`;
            return { success: true, message };
        }
    } catch (error) {
        console.error('Error fetching staff info:', error);
        return { success: false, message: 'Error fetching staff info.' };
    } finally {
        client.release();
    }
}

// Function to make ChatGPT API completion call with structured outputs
async function makeChatGPTCompletion(transcript) {
    console.log('Starting ChatGPT API call...');
    try {
        const response = await fetch('https://api.openai.com/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${OPENAI_API_KEY}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                model: 'gpt-4o-2024-08-06',
                messages: [
                    { role: 'system', content: SYSTEM_MESSAGE },
                    { role: 'user', content: transcript }
                ],
                response_format: {
                    type: "json_schema",
                    json_schema: {
                        name: "appointment_action",
                        schema: {
                            type: "object",
                            properties: {
                                action: { type: "string", enum: ["book", "reschedule", "cancel", "update", "query_doctor", "query_hospital", "query_staff", "escalate"] },
                                escalateData: { type: "object", properties: { reason: { type: "string" } }, required: ["reason"] },
                                insertData: {
                                    type: "object",
                                    properties: {
                                        customername: { type: "string" },
                                        customerdob: { type: "string" },
                                        customergender: { type: "string" },
                                        customercontact: { type: "string" },
                                        customerreason: { type: "string" },
                                        customerdate_time: { type: "string" }
                                    },
                                    required: ["customername", "customerdob", "customergender", "customercontact", "customerreason", "customerdate_time"]
                                },
                                rescheduleData: {
                                    type: "object",
                                    properties: {
                                        appointment_id: { type: "integer" },
                                        new_date_time: { type: "string" }
                                    },
                                    required: ["appointment_id", "new_date_time"]
                                },
                                deleteData: {
                                    type: "object",
                                    properties: {
                                        appointment_id: { type: "integer" }
                                    },
                                    required: ["appointment_id"]
                                },
                                updateData: {
                                    type: "object",
                                    properties: {
                                        appointment_id: { type: "integer" },
                                        customername: { type: "string", nullable: true },
                                        customerdob: { type: "string", nullable: true },
                                        customergender: { type: "string", nullable: true },
                                        customercontact: { type: "string", nullable: true },
                                        customerreason: { type: "string", nullable: true },
                                        customerdate_time: { type: "string", nullable: true }
                                    },
                                    required: ["appointment_id"],
                                    minProperties: 2
                                },
                                queryDoctorData: {
                                    type: "object",
                                    properties: {
                                        doctorName: { type: "string" }
                                    },
                                    required: ["doctorName"]
                                },
                                queryHospitalData: {
                                    type: "object",
                                    properties: {
                                        queryType: {
                                            type: "string",
                                            enum: ["address", "contact_number", "appointment_booking_hours", "general"]
                                        }
                                    },
                                    required: ["queryType"]
                                },
                                queryStaffData: {
                                    type: 'object',
                                    properties: {
                                        staffName: { type: 'string', nullable: true },
                                        role: { type: 'string', nullable: true }
                                    },
                                    required: [],
                                    minProperties: 1
                                }
                            },
                            required: ["action"],
                            additionalProperties: false
                        }
                    }
                }
            })
        });
        console.log('ChatGPT API response status:', response.status);
        const data = await response.json();
        console.log('Full ChatGPT API response:', JSON.stringify(data, null, 2));
        return data;
    } catch (error) {
        console.error('Error making ChatGPT completion call:', error);
        throw error;
    }
}

// Main function to extract and send customer details
async function processTranscriptAndSend(transcript, sessionId, callerNumber) {
    console.log(`Starting transcript processing for session ${sessionId}...`);
    try {
        const result = await makeChatGPTCompletion(transcript);

        console.log('Raw result from ChatGPT:', JSON.stringify(result, null, 2));

        if (result.choices && result.choices[0] && result.choices[0].message && result.choices[0].message.content) {
            try {
                const parsedContent = JSON.parse(result.choices[0].message.content);
                console.log('Parsed content:', JSON.stringify(parsedContent, null, 2));

                if (parsedContent.action) {
                    let message = '';

                    if (parsedContent.action === 'book' && parsedContent.insertData) {
                        const appointmentId = await insertAppointment(parsedContent.insertData);
                        if (!appointmentId) {
                            message = 'Failed to book your appointment. Please try again.';
                        } else {
                            const customerName = parsedContent.insertData.customername;
                            const dateTime = parsedContent.insertData.customerdate_time;
                            message = `Dear ${customerName}, your appointment has been booked. Appointment ID: ${appointmentId}, Date/Time: ${dateTime}`;
                        }
                    } else if (parsedContent.action === 'reschedule' && parsedContent.rescheduleData) {
                        const success = await rescheduleAppointment(parsedContent.rescheduleData);
                        const appointmentId = parsedContent.rescheduleData.appointment_id;
                        const customerName = await getCustomerName(appointmentId);
                        const newDateTime = parsedContent.rescheduleData.new_date_time;
                        if (success) {
                            if (customerName) {
                                message = `Dear ${customerName}, your appointment has been rescheduled. Appointment ID: ${appointmentId}, New Date/Time: ${newDateTime}`;
                            } else {
                                message = `Your appointment has been rescheduled. Appointment ID: ${appointmentId}, New Date/Time: ${newDateTime}`;
                            }
                        } else {
                            message = `Failed to reschedule appointment ID ${appointmentId}. Please try again.`;
                        }
                    } else if (parsedContent.action === 'cancel' && parsedContent.deleteData) {
                        const appointmentId = parsedContent.deleteData.appointment_id;
                        const customerName = await getCustomerName(appointmentId);
                        await deleteAppointment(parsedContent.deleteData);
                        if (customerName) {
                            message = `Dear ${customerName}, your appointment has been canceled. Appointment ID: ${appointmentId}`;
                        } else {
                            message = `Your appointment has been canceled. Appointment ID: ${appointmentId}`;
                        }
                    } else if (parsedContent.action === 'update' && parsedContent.updateData) {
                        const appointmentId = parsedContent.updateData.appointment_id;
                        const customerName = await getCustomerName(appointmentId);
                        const parsedAppointmentId = parseInt(appointmentId, 10);
                        if (isNaN(parsedAppointmentId)) {
                            console.error('Invalid appointment ID for update');
                            message = 'Failed to update appointment due to invalid ID.';
                        } else {
                            const { appointment_id, customerdate_time, ...otherUpdates } = parsedContent.updateData;
                            if (customerdate_time) {
                                message = 'Date/time changes should use the reschedule action. Only other fields will be updated.';
                            }
                            if (Object.keys(otherUpdates).length > 0) {
                                const updateSuccess = await updateCustomerDetails({
                                    appointment_id: parsedAppointmentId,
                                    updates: otherUpdates
                                });
                                if (updateSuccess) {
                                    message += ' Appointment details updated successfully.';
                                } else {
                                    message += ' Failed to update appointment details.';
                                }
                            } else if (!customerdate_time) {
                                message = 'No valid fields provided to update.';
                            }
                            if (customerName) {
                                message = `Dear ${customerName}, ${message} Appointment ID: ${appointmentId}`;
                            } else {
                                message = `Your appointment details: ${message} Appointment ID: ${appointmentId}`;
                            }
                        }
                    } else if (parsedContent.action === 'query_doctor' && parsedContent.queryDoctorData) {
                        let doctorInfo;
                        try {
                            doctorInfo = await fetchDoctorInfo(parsedContent.queryDoctorData);
                        } catch (error) {
                            console.error('fetchDoctorInfo failed, using fallback query:', error);
                            const { doctorName, date } = parsedContent.queryDoctorData;
                            try {
                                let result = await client.query(
                                    'SELECT id, name, specialization, regular_hours, contact_number FROM doctors WHERE LOWER(name) = LOWER($1)',
                                    [doctorName]
                                );
                                if (result.rows.length === 0) {
                                    message = `No doctor named ${doctorName} found.`;
                                    if (callerNumber) {
                                        await sendSms(callerNumber, message);
                                    }
                                    return { success: false, message };
                                }
                                const doctor = result.rows[0];
                                message = `Dr. ${doctor.name} is available ${doctor.regular_hours}.`;
                                if (date) {
                                    result = await client.query(
                                        'SELECT is_available, unavailability_reason FROM doctor_availability WHERE doctor_id = $1 AND date = $2',
                                        [doctor.id, date]
                                    );
                                    if (result.rows.length > 0) {
                                        message = result.rows[0].is_available
                                            ? `Dr. ${doctor.name} is available on ${date}.`
                                            : `Dr. ${doctor.name} is unavailable on ${date}: ${result.rows[0].unavailability_reason || 'No reason provided'}.`;
                                    } else {
                                        message = `Dr. ${doctor.name} is available on ${date}.`;
                                    }
                                }
                                if (callerNumber) {
                                    await sendSms(callerNumber, message);
                                }
                                return { success: true, message };
                            } catch (fallbackError) {
                                console.error('Fallback doctor query failed:', fallbackError);
                                message = 'Error fetching doctor info.';
                                if (callerNumber) {
                                    await sendSms(callerNumber, message);
                                }
                                return { success: false, message };
                            }
                        }
                        message = doctorInfo.message;
                        if (callerNumber && message) {
                            await sendSms(callerNumber, message);
                        }
                        return { success: doctorInfo.success, message };
                    } else if (parsedContent.action === 'query_hospital' && parsedContent.queryHospitalData) {
                        let hospitalInfo;
                        try {
                            hospitalInfo = await fetchHospitalInfo(parsedContent.queryHospitalData);
                        } catch (error) {
                            console.error('fetchHospitalInfo failed, using fallback query:', error);
                            const { queryType } = parsedContent.queryHospitalData;
                            try {
                                const result = await client.query(
                                    'SELECT name, address, landmark, staff_count, contact_number, appointment_booking_hours FROM hospital_info WHERE id = 1'
                                );
                                if (result.rows.length === 0) {
                                    message = 'No hospital info found.';
                                    if (callerNumber) {
                                        await sendSms(callerNumber, message);
                                    }
                                    return { success: false, message };
                                }
                                const hospital = result.rows[0];
                                switch (queryType.toLowerCase()) {
                                    case 'address':
                                        message = `Hospital address: ${hospital.address}.`;
                                        break;
                                    case 'contact_number':
                                        message = `Hospital contact: ${hospital.contact_number}.`;
                                        break;
                                    case 'appointment_booking_hours':
                                        message = `Booking hours: ${hospital.appointment_booking_hours}.`;
                                        break;
                                    case 'general':
                                    default:
                                        message = `${hospital.name} is at ${hospital.address}, contact ${hospital.contact_number}.`;
                                        break;
                                }
                                if (callerNumber) {
                                    await sendSms(callerNumber, message);
                                }
                                return { success: true, message };
                            } catch (fallbackError) {
                                console.error('Fallback hospital query failed:', fallbackError);
                                message = 'Error fetching hospital info.';
                                if (callerNumber) {
                                    await sendSms(callerNumber, message);
                                }
                                return { success: false, message };
                            }
                        }
                        message = hospitalInfo.message;
                        if (callerNumber && message) {
                            await sendSms(callerNumber, message);
                        }
                        return { success: hospitalInfo.success, message };
                    } else if (parsedContent.action === 'query_staff' && parsedContent.queryStaffData) {
                        let staffInfo;
                        try {
                            staffInfo = await fetchStaffInfo(parsedContent.queryStaffData);
                        } catch (error) {
                            console.error('fetchStaffInfo failed, using fallback query:', error);
                            const { staffName, role } = parsedContent.queryStaffData;
                            try {
                                if (!staffName && !role) {
                                    message = 'Please specify a staff name or role.';
                                    if (callerNumber) {
                                        await sendSms(callerNumber, message);
                                    }
                                    return { success: false, message };
                                }
                                if (staffName) {
                                    const result = await client.query(
                                        'SELECT name, role, contact_number, shift_hours FROM staff_info WHERE LOWER(name) = LOWER($1)',
                                        [staffName]
                                    );
                                    if (result.rows.length === 0) {
                                        message = `No staff named ${staffName} found.`;
                                        if (callerNumber) {
                                            await sendSms(callerNumber, message);
                                        }
                                        return { success: false, message };
                                    }
                                    const staff = result.rows[0];
                                    message = `${staff.name} is a ${staff.role}, available ${staff.shift_hours}.`;
                                    if (callerNumber) {
                                        await sendSms(callerNumber, message);
                                    }
                                    return { success: true, message };
                                } else {
                                    const result = await client.query(
                                        'SELECT name, role, contact_number, shift_hours FROM staff_info WHERE LOWER(role) = LOWER($1)',
                                        [role]
                                    );
                                    if (result.rows.length === 0) {
                                        message = `No ${role}s found.`;
                                        if (callerNumber) {
                                            await sendSms(callerNumber, message);
                                        }
                                        return { success: false, message };
                                    }
                                    const staffList = result.rows;
                                    message = `${role}s: ${staffList.map(s => `${s.name} (${s.shift_hours})`).join(', ')}.`;
                                    if (callerNumber) {
                                        await sendSms(callerNumber, message);
                                    }
                                    return { success: true, message };
                                }
                            } catch (fallbackError) {
                                console.error('Fallback staff query failed:', fallbackError);
                                message = 'Error fetching staff info.';
                                if (callerNumber) {
                                    await sendSms(callerNumber, message);
                                }
                                return { success: false, message };
                            }
                        }
                        message = staffInfo.message;
                        if (callerNumber && message) {
                            await sendSms(callerNumber, message);
                        }
                        return { success: staffInfo.success, message };
                    } else if (parsedContent.action === 'escalate' && parsedContent.escalateData) {
                        message = 'Connecting you to a hospital staff member. Please hold.';
                        if (callerNumber) {
                            await sendSms(callerNumber, 'Your query is being escalated to a staff member. You will be connected shortly.');
                        }
                        await transferCallToStaff(session.callSid);
                        return { success: true, message };
                    } else {
                        message = 'Thank you for calling Saraswati Hospital. We were unable to process your request. Please call again.';
                    }

                    // Send SMS if message is constructed and caller number is available
                    if (message && callerNumber) {
                        await sendSms(callerNumber, message);
                    }
                } else {
                    console.error('No action specified in ChatGPT response');
                }
            } catch (parseError) {
                console.error('Error parsing JSON from ChatGPT response:', parseError);
            }
        } else {
            console.error('Unexpected response structure from ChatGPT API');
        }
    } catch (error) {
        console.error('Error in processTranscriptAndSend:', error);
        if (callerNumber) {
            await sendSms(callerNumber, 'Sorry, we encountered an error processing your request. Please try again.');
        }
    }
}