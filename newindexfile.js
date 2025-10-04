import dotenv from 'dotenv';
dotenv.config();

import Fastify from 'fastify';
import fs from 'fs';
import fastifyFormBody from '@fastify/formbody';
import fastifyWs from '@fastify/websocket';
import { Pool } from 'pg';
import twilio from 'twilio';
import OpenAI from 'openai';
import { spawn } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenerativeAI } from "@google/generative-ai";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// now that .env is loaded, create clients:
const { OPENAI_API_KEY, DB_USER, DB_HOST, DB_NAME, DB_PASSWORD, DB_PORT, TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER, GEMINI_API_KEY, STAFF_PHONE_NUMBER } = process.env;

const genAI = GEMINI_API_KEY
    ? new GoogleGenerativeAI(GEMINI_API_KEY)
    : null; // if missing, we'll log + fall back to GPT

if (!OPENAI_API_KEY || !TWILIO_ACCOUNT_SID || !TWILIO_AUTH_TOKEN || !TWILIO_PHONE_NUMBER) {
    console.error('Missing required OPENAI/TWILIO envs. Check .env.');
    process.exit(1);
}
if (!GEMINI_API_KEY) {
    console.warn('[WARN] GEMINI_API_KEY not set: will always fall back to GPT.');
}
if (!STAFF_PHONE_NUMBER) {
    console.warn('[WARN] STAFF_PHONE_NUMBER not set: call transfer will fail.');
}

const fastify = Fastify();
fastify.register(fastifyFormBody);
fastify.register(fastifyWs);

const twilioClient = twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);
const openaiClient = new OpenAI({ apiKey: OPENAI_API_KEY });

const SYSTEM_MESSAGE = `
You are an AI assistant for Saraswati Hospital's Outpatient Department (OPD). Your role is to assist clients with:

1. **Appointment Actions**: Booking, rescheduling, canceling, or updating appointments.
   - **Book**: Extract: customername, customerdob (YYYY-MM-DD), customergender, customercontact (10-digit Indian number), customerreason, customerdate_time (YYYY-MM-DD HH:MM).
     - Validate: Ensure customercontact is a 10-digit number. If not, ask: "Please provide a 10-digit contact number."
   - **Reschedule**: Extract: appointment_id, new_date_time.
   - **Cancel**: Extract: appointment_id.
   - **Update**: Extract: appointment_id and any fields to update.

2. **Doctor Queries**: Answer questions about doctors (e.g., timings, specialization, availability).
   - Extract: doctorName, and optional date.
   - Return: JSON with action "query_doctor" and queryDoctorData.

3. **Hospital Queries**: Answer questions about hospital details (address, contact, booking hours).
   - Extract: queryType ("address", "contact_number", "appointment_booking_hours", or "general").
   - Return: JSON with action "query_hospital" and queryHospitalData.

4. **Staff Queries**: Answer questions about staff roles or specific staff.
   - Extract: staffName or role.
   - Return: JSON with action "query_staff" and queryStaffData.

5. **General Guidelines**:
   - Be polite and clear.
   - If data is missing, ask brief follow-up questions.
   - Respond in the user's language.
   - Only provide responses based on database data for queries.
   - For complex queries, return: { action: "escalate", escalateData: { reason: "Complex query" } }.
   - Always return structured JSON output for actions.
`;

const PORT = process.env.PORT || 5050;

const pool = new Pool({
    user: DB_USER || 'postgres',
    host: DB_HOST || 'localhost',
    database: DB_NAME || 'saraswati_hospital',
    password: DB_PASSWORD || 'root',
    port: DB_PORT || 5432,
});

const sessions = new Map();

function ffmpeg(args) {
    return new Promise((resolve, reject) => {
        const p = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
        let err = '';
        p.stderr.on('data', d => (err += d.toString()));
        p.on('close', code => (code === 0 ? resolve() : reject(new Error(err))));
    });
}

// μ-law (8k) WAV -> PCM s16le (16k) WAV
async function ulaw8kToPcm16k(inputWav, outputWav) {
    await ffmpeg(['-y', '-f', 'wav', '-i', inputWav, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', outputWav]);
}

// PCM (22k/24k/etc) WAV -> μ-law (8k) WAV
async function pcmToUlaw8k(inputWav, outputWav) {
    await ffmpeg(['-y', '-i', inputWav, '-ar', '8000', '-ac', '1', '-c:a', 'pcm_mulaw', outputWav]);
}

async function mp3ToUlaw8k(inputMp3, outputWav) {
    await ffmpeg([
        '-y', '-i', inputMp3,
        '-ar', '8000',
        '-ac', '1',
        '-c:a', 'pcm_mulaw',
        '-f', 'wav',
        outputWav
    ]);
}

// ============ AUDIO PROCESSING UTILITIES ============

class AudioBuffer {
    constructor(sessionId) {
        this.sessionId = sessionId;
        this.chunks = [];
        this.filePath = path.join(__dirname, `audio_${sessionId}.wav`);
    }

    append(base64Audio) {
        this.chunks.push(Buffer.from(base64Audio, 'base64'));
    }

    async save() {
        const buffer = Buffer.concat(this.chunks);
        // Convert µ-law to PCM WAV format
        const wavHeader = this.createWavHeader(buffer.length);
        const wavFile = Buffer.concat([wavHeader, buffer]);
        fs.writeFileSync(this.filePath, wavFile);
        return this.filePath;
    }

    createWavHeader(dataLength) {
        const header = Buffer.alloc(44);
        header.write('RIFF', 0);
        header.writeUInt32LE(36 + dataLength, 4);
        header.write('WAVE', 8);
        header.write('fmt ', 12);
        header.writeUInt32LE(16, 16);
        header.writeUInt16LE(7, 20); // µ-law format
        header.writeUInt16LE(1, 22); // mono
        header.writeUInt32LE(8000, 24); // sample rate
        header.writeUInt32LE(8000, 28); // byte rate
        header.writeUInt16LE(1, 32); // block align
        header.writeUInt16LE(8, 34); // bits per sample
        header.write('data', 36);
        header.writeUInt32LE(dataLength, 40);
        return header;
    }

    cleanup() {
        if (fs.existsSync(this.filePath)) {
            fs.unlinkSync(this.filePath);
        }
        this.chunks = [];
    }
}

// ============ WHISPER STT ============
async function transcribeAudio(filePath) {
    try {
        const transcription = await openaiClient.audio.transcriptions.create({
            file: fs.createReadStream(filePath),
            model: "whisper-1",
        });
        console.log("STT: Used Whisper API ✅");
        return transcription.text;
    } catch (err) {
        console.warn("STT fallback → Local Whisper:", err.message);
        return await transcribeWithLocalWhisper(filePath);
    }
}

function transcribeWithLocalWhisper(filePath) {
    return new Promise((resolve, reject) => {
        console.log(`Starting Whisper transcription for: ${filePath}`);

        // Using whisper.cpp command-line tool
        // Alternative: Use Python's whisper or faster-whisper
        const whisper = spawn('whisper', [
            filePath,
            '--model', 'small',
            '--language', 'en',
            '--output_format', 'txt',
            '--output_dir', __dirname
        ]);

        let transcript = '';
        let errorOutput = '';

        whisper.stdout.on('data', (data) => {
            transcript += data.toString();
        });

        whisper.stderr.on('data', (data) => {
            errorOutput += data.toString();
            console.log('Whisper:', data.toString());
        });

        whisper.on('close', () => {
            // Most CLIs write `${basename}.txt` or `${basename}.wav.txt`
            const base = path.basename(filePath);
            const cand1 = path.join(__dirname, `${base}.txt`);
            const cand2 = path.join(__dirname, base.replace(/\.wav$/i, '.wav.txt'));
            const out = fs.existsSync(cand1) ? cand1 : fs.existsSync(cand2) ? cand2 : null;
            if (!out) return reject(new Error(`Whisper txt not found. ${errorOutput}`));
            resolve(fs.readFileSync(out, 'utf8').trim());
        });
        whisper.on('error', (error) => {
            reject(error);
        });
    });
}

// ============ GPT TEXT COMPLETION ============

async function getGPTReply(history, userText) {
    // try Gemini first (strict JSON by prompt discipline)
    try {
        if (!genAI) throw new Error('Gemini not configured');

        const model = genAI.getGenerativeModel({ model: "gemini-1.5-pro" });
        const context = history.map(m => `${m.role.toUpperCase()}: ${m.content}`).join("\n");

        const prompt = `
You are Saraswati Hospital AI Assistant.
Return ONLY valid JSON with this schema (no prose, no markdown):

{
  "action": "book|reschedule|cancel|update|query_doctor|query_hospital|query_staff|escalate|conversation",
  "escalateData": { "reason": "string" },
  "insertData": {
    "customername": "string",
    "customerdob": "YYYY-MM-DD",
    "customergender": "string",
    "customercontact": "10-digit string",
    "customerreason": "string",
    "customerdate_time": "YYYY-MM-DD HH:MM"
  },
  "rescheduleData": { "appointment_id": number, "new_date_time": "YYYY-MM-DD HH:MM" },
  "deleteData": { "appointment_id": number },
  "updateData": {
    "appointment_id": number,
    "customername": "string|null",
    "customerdob": "string|null",
    "customergender": "string|null",
    "customercontact": "string|null",
    "customerreason": "string|null",
    "customerdate_time": "string|null"
  },
  "queryDoctorData": { "doctorName": "string" },
  "queryHospitalData": { "queryType": "address|contact_number|appointment_booking_hours|general" },
  "queryStaffData": { "staffName": "string|null", "role": "string|null" },
  "message": "string (optional for conversation)"
}

Conversation:
${context}

USER: ${userText}
ASSISTANT JSON:
`;

        const result = await model.generateContent(prompt);
        const text = result.response.text().trim();
        console.log("LLM: Used Gemini 1.5 Pro ✅");
        return text; // should be JSON string
    } catch (geminiErr) {
        console.warn("LLM fallback → GPT-4o-mini:", geminiErr?.message || geminiErr);

        const messages = [{ role: 'system', content: SYSTEM_MESSAGE }, ...history, { role: 'user', content: userText }];
        const response = await openaiClient.chat.completions.create({
            model: 'gpt-4o-mini',
            temperature: 0.2,
            messages,
            response_format: {
                type: "json_schema",
                json_schema: {
                    name: "appointment_action",
                    schema: {
                        type: "object",
                        additionalProperties: false,
                        required: ["action"],
                        properties: {
                            action: { type: "string", enum: ["book", "reschedule", "cancel", "update", "query_doctor", "query_hospital", "query_staff", "escalate", "conversation"] },
                            escalateData: { type: "object", properties: { reason: { type: "string" } } },
                            insertData: {
                                type: "object", properties: {
                                    customername: { type: "string" }, customerdob: { type: "string" }, customergender: { type: "string" },
                                    customercontact: { type: "string" }, customerreason: { type: "string" }, customerdate_time: { type: "string" }
                                }
                            },
                            rescheduleData: { type: "object", properties: { appointment_id: { type: "integer" }, new_date_time: { type: "string" } } },
                            deleteData: { type: "object", properties: { appointment_id: { type: "integer" } } },
                            updateData: {
                                type: "object", properties: {
                                    appointment_id: { type: "integer" },
                                    customername: { type: ["string", "null"] }, customerdob: { type: ["string", "null"] }, customergender: { type: ["string", "null"] },
                                    customercontact: { type: ["string", "null"] }, customerreason: { type: ["string", "null"] }, customerdate_time: { type: ["string", "null"] }
                                }
                            },
                            queryDoctorData: { type: "object", properties: { doctorName: { type: "string" } } },
                            queryHospitalData: {
                                type: "object", properties: {
                                    queryType: { type: "string", enum: ["address", "contact_number", "appointment_booking_hours", "general"] }
                                }
                            },
                            queryStaffData: {
                                type: "object", properties: {
                                    staffName: { type: ["string", "null"] }, role: { type: ["string", "null"] }
                                }
                            },
                            message: { type: "string" }
                        }
                    }
                }
            }
        });
        return response.choices[0].message.content; // guaranteed JSON
    }
}


// ============ FIXED TTS FUNCTION ============
async function synthesizeSpeech(text, sessionId) {
    const outputPath = path.join(__dirname, `response_${sessionId}.mp3`);
    try {
        const mp3 = await openaiClient.audio.speech.create({
            model: "tts-1",
            voice: "alloy",
            input: text,
        });
        const buffer = Buffer.from(await mp3.arrayBuffer());
        fs.writeFileSync(outputPath, buffer);
        console.log("TTS: Used OpenAI TTS ✅");
        return outputPath; // Returns MP3 path
    } catch (err) {
        console.warn("TTS fallback → Local Coqui:", err.message);
        // Coqui returns WAV
        const wavPath = path.join(__dirname, `response_${sessionId}.wav`);
        await synthesizeWithCoqui(text, sessionId);
        return wavPath; // Returns WAV path
    }
}

function synthesizeWithCoqui(text, sessionId) {
    return new Promise((resolve, reject) => {
        const outputPath = path.join(__dirname, `response_${sessionId}.wav`);
        console.log(`Starting TTS for session ${sessionId}`);

        // Call Python TTS script
        const tts = spawn('python3', [
            path.join(__dirname, 'tts_script.py'),
            text,
            outputPath
        ]);

        let errorOutput = '';

        tts.stderr.on('data', (data) => {
            errorOutput += data.toString();
            console.log('TTS:', data.toString());
        });

        tts.on('close', (code) => {
            if (code === 0 && fs.existsSync(outputPath)) {
                resolve(outputPath);
            } else {
                reject(new Error(`TTS failed with code ${code}: ${errorOutput}`));
            }
        });

        tts.on('error', (error) => {
            reject(error);
        });
    });
}

// ============ AUDIO STREAMING TO TWILIO ============

function streamAudioToTwilio(connection, streamSid, filePath) {
    return new Promise((resolve, reject) => {
        console.log(`🔊 Streaming audio to Twilio: ${filePath}`);
        console.log(`📡 StreamSID: ${streamSid}`);
        
        if (!fs.existsSync(filePath)) {
            return reject(new Error(`Audio file not found: ${filePath}`));
        }
        
        const audioData = fs.readFileSync(filePath);
        console.log(`📦 Audio file size: ${audioData.length} bytes`)

        // Read WAV file and convert to µ-law for Twilio
        // Skip WAV header (44 bytes) and get raw audio
        const rawAudio = audioData.slice(44);

        // Split into chunks (Twilio prefers 20ms chunks = 160 bytes at 8kHz)
        const chunkSize = 160;
        let offset = 0;

        const sendChunk = () => {
            if (offset >= rawAudio.length) {
                // Send mark to indicate completion
                connection.send(JSON.stringify({
                    event: 'mark',
                    streamSid: streamSid,
                    mark: { name: 'audio_complete' }
                }));
                resolve();
                return;
            }

            const chunk = rawAudio.slice(offset, offset + chunkSize);
            const base64Chunk = chunk.toString('base64');

            connection.send(JSON.stringify({
                event: 'media',
                streamSid: streamSid,
                media: { payload: base64Chunk }
            }));

            offset += chunkSize;

            // Send next chunk after small delay to simulate streaming
            setTimeout(sendChunk, 20);
        };

        sendChunk();
    });
}

// ============ DATABASE FUNCTIONS (keeping existing) ============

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
        console.log('All database tables are ready.');
    } catch (error) {
        console.error('Error creating tables:', error);
    } finally {
        client.release();
    }
}

async function seedHospitalInfo() {
    const client = await pool.connect();
    try {
        const result = await client.query('SELECT COUNT(*) FROM hospital_info');
        if (parseInt(result.rows[0].count, 10) === 0) {
            await client.query(`
                INSERT INTO hospital_info (id, name, address, contact_number, appointment_booking_hours)
                VALUES (1, 'Saraswati Hospital', '123 Main Road, Mumbai', '+91-9876543210', 'Mon-Sat 08:00-18:00')
            `);
            console.log('Seeded default hospital_info row.');
        }
    } catch (error) {
        console.error('Error seeding hospital_info:', error);
    } finally {
        client.release();
    }
}

createTableIfNotExists().then(seedHospitalInfo);

async function isWithinBookingHours(customerdate_time) {
    const client = await pool.connect();
    try {
        const result = await client.query('SELECT appointment_booking_hours FROM hospital_info WHERE id = 1');
        if (result.rows.length === 0) {
            console.warn('Hospital booking hours not set. Using default: Mon-Sat 08:00-18:00');
            return { isValid: true }; // or treat as default allowed
        }
        const bookingHours = result.rows[0].appointment_booking_hours;
        const [days, timeRange] = bookingHours.split(' ');
        const [startTime, endTime] = timeRange.split('-').map(t => t.padStart(5, '0'));
        const [startHour, startMinute] = startTime.split(':').map(Number);
        const [endHour, endMinute] = endTime.split(':').map(Number);

        const appointmentDate = new Date(customerdate_time.replace(' ', 'T'));
        const dayOfWeek = appointmentDate.toLocaleString('en-US', { weekday: 'short' });
        const appointmentHour = appointmentDate.getHours();
        const appointmentMinute = appointmentDate.getMinutes();

        const daysOfWeek = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        const dayRanges = days.split(',').map(range => {
            if (range.includes('-')) {
                const [startDay, endDay] = range.split('-');
                return { start: startDay, end: endDay };
            }
            return { start: range, end: range };
        });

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
            return { isValid: false, message: `Booking only available on ${days}.` };
        }

        const appointmentTimeInMinutes = appointmentHour * 60 + appointmentMinute;
        const startTimeInMinutes = startHour * 60 + startMinute;
        const endTimeInMinutes = endHour * 60 + endMinute;

        if (appointmentTimeInMinutes < startTimeInMinutes || appointmentTimeInMinutes > endTimeInMinutes) {
            return { isValid: false, message: `Booking hours: ${bookingHours}.` };
        }

        return { isValid: true };
    } catch (error) {
        console.error('Error checking booking hours:', error);
        return { isValid: false, message: 'Error checking booking hours.' };
    } finally {
        client.release();
    }
}

// [Keep all other database functions from original code: insertAppointment, rescheduleAppointment, 
// deleteAppointment, updateCustomerDetails, fetchDoctorInfo, fetchHospitalInfo, fetchStaffInfo, 
// getCustomerName, sendSms, transferCallToStaff - they remain unchanged]

// ============ ROUTES ============

fastify.get('/', async (request, reply) => {
    reply.send({ message: 'Twilio Media Stream Server with Hybrid Pipeline is running!' });
});

fastify.all('/incoming-call', async (request, reply) => {
    console.log('Incoming call received');

    const twimlResponse = `<?xml version="1.0" encoding="UTF-8"?>
                          <Response>
                              <Say>Hi, you have called Saraswati Hospital. How can we help?</Say>
                              <Connect>
                                  <Stream url="wss://${request.headers.host}/media-stream" />

                              </Connect>
                          </Response>`;

    reply.type('text/xml').send(twimlResponse);
});

// ============ WEBSOCKET ROUTE ============

fastify.register(async (fastify) => {
    fastify.get('/media-stream', { websocket: true }, (connection, req) => {
        console.log('Client connected to media stream');

        const sessionId = req.headers['x-twilio-call-sid'] || `session_${Date.now()}`;
        const audioBuffer = new AudioBuffer(sessionId);

        let session = {
            sessionId,
            streamSid: null,
            callSid: null,
            callerNumber: null,
            conversationHistory: [],
            audioBuffer,
            isProcessing: false,
            silenceTimeout: null
        };

        sessions.set(sessionId, session);

        // Handle incoming messages from Twilio
        connection.on('message', async (message) => {
            try {
                const data = JSON.parse(message);

                switch (data.event) {
                    case 'media':
                        // Buffer audio chunks
                        audioBuffer.append(data.media.payload);

                        // Reset silence timeout (process after 2 seconds of silence)
                        clearTimeout(session.silenceTimeout);
                        session.silenceTimeout = setTimeout(async () => {
                            await processAudioBuffer(session, connection);
                        }, 2000);
                        break;

                    case 'start':
                        session.streamSid = data.start.streamSid;
                        session.callSid = data.start.callSid;
                        console.log('Stream started:', session.streamSid);

                        // Fetch caller number
                        twilioClient.calls(session.callSid).fetch()
                            .then(call => {
                                session.callerNumber = call.from;
                                console.log('Caller number:', session.callerNumber);
                            })
                            .catch(err => console.error('Error fetching caller:', err));
                        break;

                    case 'stop':
                        console.log('Stream stopped');
                        await processAudioBuffer(session, connection);
                        break;

                    default:
                        console.log('Received event:', data.event);
                        break;
                }
            } catch (error) {
                console.error('Error parsing Twilio message:', error);
            }
        });

        connection.on('close', async () => {
            console.log(`Client disconnected: ${sessionId}`);
            clearTimeout(session.silenceTimeout);
            audioBuffer.cleanup();

            // Cleanup response audio files
            ['wav', 'mp3', '_ulaw8k.wav'].forEach(suffix => {
                const p = suffix === '_ulaw8k.wav'
                    ? path.join(__dirname, `response_${sessionId}${suffix}`)
                    : path.join(__dirname, `response_${sessionId}.${suffix}`);
                if (fs.existsSync(p)) try { fs.unlinkSync(p); } catch { }
            });

            sessions.delete(sessionId);
        });

        connection.on('error', (error) => {
            console.error('WebSocket error:', error);
        });
    });
});

// ============ AUDIO PROCESSING PIPELINE ============
async function processAudioBuffer(session, connection) {
    if (session.isProcessing || session.audioBuffer.chunks.length === 0) {
        return;
    }

    session.isProcessing = true;
    console.log(`Processing audio for session: ${session.sessionId}`);

    try {
        // Step 1: Save raw Twilio µ-law audio
        const ulawWav = await session.audioBuffer.save();
        console.log('Audio saved:', ulawWav);

        // Step 2: Convert µ-law → PCM16k for Whisper
        const pcm16kWav = ulawWav.replace('.wav', '_pcm16k.wav');
        await ulaw8kToPcm16k(ulawWav, pcm16kWav);

        // Step 3: Transcribe with Whisper
        const transcript = await transcribeAudio(pcm16kWav);
        console.log('User transcript:', transcript);

        if (!transcript || transcript.trim().length === 0) {
            console.log('Empty transcript, skipping');
            session.isProcessing = false;
            session.audioBuffer.cleanup();
            if (fs.existsSync(pcm16kWav)) fs.unlinkSync(pcm16kWav);
            return;
        }

        // Step 4: Get AI reply
        const gptResponse = await getGPTReply(session.conversationHistory, transcript);
        console.log('GPT response:', gptResponse);

        session.conversationHistory.push(
            { role: 'user', content: transcript },
            { role: 'assistant', content: gptResponse }
        );

        let finalResponse = gptResponse;
        try {
            const parsedAction = JSON.parse(gptResponse);

            // Handle conversation action (just use the message)
            if (parsedAction.action === 'conversation' && parsedAction.message) {
                finalResponse = parsedAction.message;
            }
            // Handle other actions that need DB operations
            else if (parsedAction.action && parsedAction.action !== 'conversation') {
                const actionResult = await processAction(parsedAction, session);
                finalResponse = actionResult.message || 'I apologize, but I encountered an issue processing your request.';
            }
            // Fallback if no message is provided
            else if (parsedAction.message) {
                finalResponse = parsedAction.message;
            }
        } catch (parseErr) {
            // Not JSON or invalid JSON → treat entire response as conversational text
            console.log('Response is not JSON, using as direct text');
            finalResponse = gptResponse;
        }

        // Step 5: Generate TTS (returns MP3 or WAV depending on provider)
        const ttsOutput = await synthesizeSpeech(finalResponse, session.sessionId);

        // Step 6: Convert to µ-law
        const ttsUlaw = ttsOutput.replace(/\.(mp3|wav)$/, '_ulaw8k.wav');
        if (ttsOutput.endsWith('.mp3')) {
            await mp3ToUlaw8k(ttsOutput, ttsUlaw);
        } else {
            await pcmToUlaw8k(ttsOutput, ttsUlaw);
        }

        // Step 7: Stream to Twilio
        await streamAudioToTwilio(connection, session.streamSid, ttsUlaw);
        
        console.log('Audio streamed to caller');

        // Cleanup all temporary files
        session.audioBuffer.cleanup();
        [ulawWav, pcm16kWav, ttsOutput, ttsUlaw].forEach(file => {
            if (fs.existsSync(file)) fs.unlinkSync(file);
        });

    } catch (error) {
        console.error('Error in audio processing pipeline:', error);

        try {
            const errorMessage = 'Sorry, I encountered an error. Please try again.';
            const errorOutput = await synthesizeSpeech(errorMessage, session.sessionId);

            const errorUlaw = errorOutput.replace(/\.(mp3|wav)$/, '_error_ulaw8k.wav');
            if (errorOutput.endsWith('.mp3')) {
                await mp3ToUlaw8k(errorOutput, errorUlaw);
            } else {
                await pcmToUlaw8k(errorOutput, errorUlaw);
            }

            await streamAudioToTwilio(connection, session.streamSid, errorUlaw);

            // Cleanup error files
            if (fs.existsSync(errorOutput)) fs.unlinkSync(errorOutput);
            if (fs.existsSync(errorUlaw)) fs.unlinkSync(errorUlaw);
        } catch (ttsError) {
            console.error('Error generating error message:', ttsError);
        }
    } finally {
        session.isProcessing = false;
    }
}


// ============ ACTION PROCESSING ============

// ============ COMPLETE ACTION PROCESSING FUNCTION ============
// This integrates all database operations with the new pipeline

async function processAction(parsedContent, session) {
    console.log('Processing action:', parsedContent.action);

    try {
        let message = '';
        let success = false;

        switch (parsedContent.action) {
            case 'book':
                if (parsedContent.insertData) {
                    const bookingResult = await insertAppointment(parsedContent.insertData);

                    if (bookingResult.success === false) {
                        // Booking hours validation failed
                        message = bookingResult.message;
                        success = false;
                    } else {
                        const appointmentId = bookingResult;
                        const customerName = parsedContent.insertData.customername;
                        const dateTime = parsedContent.insertData.customerdate_time;
                        message = `Dear ${customerName}, your appointment has been booked successfully. Your appointment ID is ${appointmentId}, scheduled for ${dateTime}. We look forward to seeing you.`;
                        success = true;

                        // Send SMS confirmation
                        if (session.callerNumber) {
                            await sendSms(session.callerNumber, message);
                        }
                    }
                } else {
                    message = 'I need more information to book your appointment. Please provide your name, date of birth, gender, contact number, reason for visit, and preferred date and time.';
                }
                break;

            case 'reschedule':
                if (parsedContent.rescheduleData) {
                    const rescheduleSuccess = await rescheduleAppointment(parsedContent.rescheduleData);
                    const appointmentId = parsedContent.rescheduleData.appointment_id;
                    const newDateTime = parsedContent.rescheduleData.new_date_time;

                    if (rescheduleSuccess) {
                        const customerName = await getCustomerName(appointmentId);
                        if (customerName) {
                            message = `Dear ${customerName}, your appointment ${appointmentId} has been successfully rescheduled to ${newDateTime}. See you then!`;
                        } else {
                            message = `Your appointment ${appointmentId} has been rescheduled to ${newDateTime}.`;
                        }
                        success = true;

                        if (session.callerNumber) {
                            await sendSms(session.callerNumber, message);
                        }
                    } else {
                        message = `I couldn't find appointment ${appointmentId}. Please verify the appointment ID and try again.`;
                    }
                } else {
                    message = 'To reschedule, I need your appointment ID and the new date and time.';
                }
                break;

            case 'cancel':
                if (parsedContent.deleteData) {
                    const appointmentId = parsedContent.deleteData.appointment_id;
                    const customerName = await getCustomerName(appointmentId);
                    const cancelSuccess = await deleteAppointment(parsedContent.deleteData);

                    if (cancelSuccess) {
                        if (customerName) {
                            message = `Dear ${customerName}, your appointment ${appointmentId} has been cancelled. If you need to book another appointment, feel free to call us.`;
                        } else {
                            message = `Appointment ${appointmentId} has been cancelled successfully.`;
                        }
                        success = true;

                        if (session.callerNumber) {
                            await sendSms(session.callerNumber, message);
                        }
                    } else {
                        message = `I couldn't find appointment ${appointmentId}. Please check the ID and try again.`;
                    }
                } else {
                    message = 'To cancel an appointment, I need the appointment ID.';
                }
                break;

            case 'update':
                if (parsedContent.updateData) {
                    const appointmentId = parsedContent.updateData.appointment_id;
                    const customerName = await getCustomerName(appointmentId);

                    // Separate customerdate_time from other updates
                    const { appointment_id, customerdate_time, ...otherUpdates } = parsedContent.updateData;

                    if (customerdate_time) {
                        message = 'To change the appointment date or time, please use the reschedule option. ';
                    }

                    if (Object.keys(otherUpdates).length > 0) {
                        const updateSuccess = await updateCustomerDetails({
                            appointment_id: parseInt(appointmentId, 10),
                            updates: otherUpdates
                        });

                        if (updateSuccess) {
                            message += `Your appointment ${appointmentId} details have been updated successfully.`;
                            success = true;

                            if (session.callerNumber) {
                                await sendSms(session.callerNumber, message);
                            }
                        } else {
                            message += `Failed to update appointment ${appointmentId}. Please try again.`;
                        }
                    } else if (!customerdate_time) {
                        message = 'Please specify which details you would like to update.';
                    }
                } else {
                    message = 'To update an appointment, I need the appointment ID and the details to change.';
                }
                break;

            case 'query_doctor':
                if (parsedContent.queryDoctorData) {
                    const doctorInfo = await fetchDoctorInfo(parsedContent.queryDoctorData);
                    message = doctorInfo.message;
                    success = doctorInfo.success;

                    if (session.callerNumber && message) {
                        await sendSms(session.callerNumber, message);
                    }
                } else {
                    message = 'Which doctor would you like information about?';
                }
                break;

            case 'query_hospital':
                if (parsedContent.queryHospitalData) {
                    const hospitalInfo = await fetchHospitalInfo(parsedContent.queryHospitalData);
                    message = hospitalInfo.message;
                    success = hospitalInfo.success;

                    if (session.callerNumber && message) {
                        await sendSms(session.callerNumber, message);
                    }
                } else {
                    message = 'What information about the hospital would you like to know?';
                }
                break;

            case 'query_staff':
                if (parsedContent.queryStaffData) {
                    const staffInfo = await fetchStaffInfo(parsedContent.queryStaffData);
                    message = staffInfo.message;
                    success = staffInfo.success;

                    if (session.callerNumber && message) {
                        await sendSms(session.callerNumber, message);
                    }
                } else {
                    message = 'Which staff member or role would you like information about?';
                }
                break;

            case 'escalate':
                if (parsedContent.escalateData) {
                    message = 'I understand you need additional assistance. Let me connect you with a staff member who can help you better. Please hold.';
                    success = true;

                    if (session.callerNumber) {
                        await sendSms(
                            session.callerNumber,
                            'Your call is being transferred to a hospital staff member. They will assist you shortly.'
                        );
                    }

                    // Transfer the call
                    await transferCallToStaff(session.callSid);
                } else {
                    message = 'Let me connect you with a staff member.';
                    await transferCallToStaff(session.callSid);
                }
                break;

            default:
                message = 'I apologize, but I didn\'t understand your request. Could you please rephrase that?';
                success = false;
        }

        return { success, message };

    } catch (error) {
        console.error('Error processing action:', error);

        // Send error notification via SMS if possible
        if (session.callerNumber) {
            await sendSms(
                session.callerNumber,
                'We encountered an error processing your request. Please try again or call back later.'
            );
        }

        return {
            success: false,
            message: 'I apologize, but I encountered an error processing your request. Please try again.'
        };
    }
}

// ============ HELPER FUNCTIONS (keep from original code) ============

async function insertAppointment(data) {
    const client = await pool.connect();
    try {
        const bookingHoursCheck = await isWithinBookingHours(data.customerdate_time);
        if (!bookingHoursCheck.isValid) {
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

        const appointmentId = result.rows[0].id;
        console.log(`Appointment booked successfully. ID: ${appointmentId}`);
        return appointmentId;
    } catch (error) {
        console.error('Error inserting appointment:', error);
        throw error;
    } finally {
        client.release();
    }
}

async function rescheduleAppointment(data) {
    const client = await pool.connect();
    try {
        const result = await client.query(
            'UPDATE customer_details SET customerdate_time = $1 WHERE id = $2',
            [data.new_date_time, data.appointment_id]
        );
        return result.rowCount > 0;
    } catch (error) {
        console.error('Error rescheduling appointment:', error);
        return false;
    } finally {
        client.release();
    }
}

async function deleteAppointment(data) {
    const client = await pool.connect();
    try {
        const result = await client.query(
            'DELETE FROM customer_details WHERE id = $1',
            [data.appointment_id]
        );
        return result.rowCount > 0;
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

        if (!appointment_id || !updates || Object.keys(updates).length === 0) {
            return false;
        }

        let setClauses = [];
        let queryValues = [];
        let paramIndex = 1;

        for (const key in updates) {
            if (updates.hasOwnProperty(key) && updates[key] !== null) {
                setClauses.push(`${key} = $${paramIndex++}`);
                queryValues.push(updates[key]);
            }
        }

        if (setClauses.length === 0) {
            return false;
        }

        queryValues.push(appointment_id);
        const query = `UPDATE customer_details SET ${setClauses.join(', ')} WHERE id = $${paramIndex}`;
        const result = await client.query(query, queryValues);

        return result.rowCount > 0;
    } catch (error) {
        console.error('Error updating appointment:', error);
        return false;
    } finally {
        client.release();
    }
}

async function getCustomerName(appointmentId) {
    const client = await pool.connect();
    try {
        const result = await client.query(
            'SELECT customername FROM customer_details WHERE id = $1',
            [appointmentId]
        );
        return result.rows.length > 0 ? result.rows[0].customername : null;
    } catch (error) {
        console.error('Error fetching customer name:', error);
        return null;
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
            return { success: false, message: `I couldn't find a doctor named ${doctorName} in our records.` };
        }

        const doctor = result.rows[0];
        let message = `Dr. ${doctor.name} specializes in ${doctor.specialization} and is available ${doctor.regular_hours}.`;

        if (date) {
            result = await client.query(
                'SELECT is_available, unavailability_reason FROM doctor_availability WHERE doctor_id = $1 AND date = $2',
                [doctor.id, date]
            );

            if (result.rows.length > 0) {
                const availability = result.rows[0];
                message = availability.is_available
                    ? `Dr. ${doctor.name} is available on ${date}.`
                    : `Dr. ${doctor.name} is not available on ${date}. ${availability.unavailability_reason || 'Please choose another date.'}`;
            } else {
                message += ` Dr. ${doctor.name} appears to be available on ${date}.`;
            }
        }

        return { success: true, message };
    } catch (error) {
        console.error('Error fetching doctor info:', error);
        return { success: false, message: 'I encountered an error fetching doctor information.' };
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
            return { success: false, message: 'Hospital information is not available at the moment.' };
        }

        const hospital = result.rows[0];
        let message;

        switch (queryType.toLowerCase()) {
            case 'address':
                message = `Our hospital is located at ${hospital.address}${hospital.landmark ? ', near ' + hospital.landmark : ''}.`;
                break;
            case 'contact_number':
                message = `You can reach us at ${hospital.contact_number}.`;
                break;
            case 'appointment_booking_hours':
                message = `Appointment booking is available ${hospital.appointment_booking_hours}.`;
                break;
            case 'general':
            default:
                message = `${hospital.name} is located at ${hospital.address}. You can contact us at ${hospital.contact_number}. Appointment booking hours are ${hospital.appointment_booking_hours}.`;
                break;
        }

        return { success: true, message };
    } catch (error) {
        console.error('Error fetching hospital info:', error);
        return { success: false, message: 'I encountered an error fetching hospital information.' };
    } finally {
        client.release();
    }
}

async function fetchStaffInfo(query) {
    const client = await pool.connect();
    try {
        const { staffName, role } = query;

        if (!staffName && !role) {
            return { success: false, message: 'Please specify a staff member name or role.' };
        }

        if (staffName) {
            const result = await client.query(
                'SELECT name, role, contact_number, shift_hours FROM staff_info WHERE LOWER(name) = LOWER($1)',
                [staffName]
            );

            if (result.rows.length === 0) {
                return { success: false, message: `I couldn't find ${staffName} in our staff records.` };
            }

            const staff = result.rows[0];
            return {
                success: true,
                message: `${staff.name} is a ${staff.role} at our hospital, available during ${staff.shift_hours}.`
            };
        } else {
            const result = await client.query(
                'SELECT name, role, contact_number, shift_hours FROM staff_info WHERE LOWER(role) = LOWER($1)',
                [role]
            );

            if (result.rows.length === 0) {
                return { success: false, message: `We don't have any ${role}s listed in our system.` };
            }

            const staffList = result.rows.map(s => `${s.name} (${s.shift_hours})`).join(', ');
            return {
                success: true,
                message: `Our ${role}s are: ${staffList}.`
            };
        }
    } catch (error) {
        console.error('Error fetching staff info:', error);
        return { success: false, message: 'I encountered an error fetching staff information.' };
    } finally {
        client.release();
    }
}

async function sendSms(to, message) {
    try {
        await twilioClient.messages.create({
            body: message,
            from: TWILIO_PHONE_NUMBER,
            to: to
        });
        console.log(`SMS sent to ${to}`);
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

// ============ START SERVER ============

fastify.listen({ port: PORT, host: '0.0.0.0' }, (err) => {
    if (err) {
        console.error(err);
        process.exit(1);
    }
    console.log(`Hybrid Voice Assistant Server listening on port ${PORT}`);
    console.log('Pipeline: Twilio → Whisper STT (API→Local) → Gemini (→GPT) → TTS (OpenAI→Coqui) → Twilio');

});