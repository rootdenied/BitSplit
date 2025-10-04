import express from 'express';
import dotenv from 'dotenv';
import cors from 'cors';
import { Pool } from 'pg';
import { WebSocketServer } from 'ws';
import path from 'path';
import { fileURLToPath } from 'url';
import { dirname } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json());

// PostgreSQL connection setup
const pool = new Pool({
  user: process.env.DB_USER,
  host: process.env.DB_HOST,
  database: process.env.DB_NAME,
  password: process.env.DB_PASSWORD,
  port: process.env.DB_PORT,
});

// Serve static files (like index.html)
app.use(express.static(path.join(__dirname, 'public')));

// Route: Home page
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html')); // Ensure this points to your HTML file
});

// Create a WebSocket server
const WS_PORT = process.env.WS_PORT || 8080; // Define a separate port for WebSocket
const wss = new WebSocketServer({ port: WS_PORT });

// Store connected WebSocket clients
const clients = new Set();

wss.on('connection', ws => {
  console.log('WebSocket client connected');
  clients.add(ws);

  ws.on('message', message => {
    console.log('Received message from WebSocket client:', message.toString());
    // Optionally handle messages from clients, e.g., for specific data requests
  });

  ws.on('close', () => {
    console.log('WebSocket client disconnected');
    clients.delete(ws);
  });

  ws.on('error', error => {
    console.error('WebSocket error:', error);
  });
});

// Function to broadcast messages to all connected WebSocket clients
const broadcast = (data) => {
  clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(JSON.stringify(data));
    }
  });
};

// Middleware to broadcast after successful database operations
const broadcastUpdate = (type, data) => {
  broadcast({ type, data });
};

// ---------- DOCTORS ----------
app.get('/api/doctors', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM doctors ORDER BY id');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/doctors', async (req, res) => {
  const { name, specialization, regular_hours, contact_number } = req.body;

  if (!name || !specialization) {
    return res.status(400).json({ error: 'Name and specialization are required' });
  }

  try {
    const result = await pool.query(
      'INSERT INTO doctors (name, specialization, regular_hours, contact_number) VALUES ($1, $2, $3, $4) RETURNING *',
      [name, specialization, regular_hours || null, contact_number || null]
    );
    res.status(201).json({ message: 'Doctor added successfully', doctor: result.rows[0] });
    broadcastUpdate('doctor_added', result.rows[0]); // Broadcast update
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.put('/api/doctors/:id', async (req, res) => {
  const { id } = req.params;
  const { name, specialization, regular_hours, contact_number } = req.body;

  if (!name || !specialization) {
    return res.status(400).json({ error: 'Name and specialization are required' });
  }

  try {
    const result = await pool.query(
      `UPDATE doctors SET name = $1, specialization = $2, regular_hours = $3, contact_number = $4
       WHERE id = $5 RETURNING *`,
      [name, specialization, regular_hours || null, contact_number || null, id]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Doctor not found' });
    }

    res.json({ message: 'Doctor updated successfully', doctor: result.rows[0] });
    broadcastUpdate('doctor_updated', result.rows[0]); // Broadcast update
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.delete('/api/doctors/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const result = await pool.query('DELETE FROM doctors WHERE id = $1', [id]);
    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Doctor not found' });
    }
    res.json({ message: 'Doctor deleted successfully' });
    broadcastUpdate('doctor_deleted', { id: parseInt(id) }); // Broadcast update
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------- DOCTOR AVAILABILITY ----------
app.get('/api/availability', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT a.*, d.name AS doctor_name, d.specialization AS doctor_specialization
      FROM doctor_availability a
      JOIN doctors d ON a.doctor_id = d.id
      ORDER BY a.date, a.doctor_id
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/availability', async (req, res) => {
  const { doctor_id, date, is_available, unavailability_reason } = req.body;

  if (!doctor_id || !date || is_available === undefined) {
    return res.status(400).json({ error: 'Doctor ID, date, and availability status are required' });
  }

  try {
    const result = await pool.query(
      `INSERT INTO doctor_availability (doctor_id, date, is_available, unavailability_reason)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [doctor_id, date, is_available, unavailability_reason || null]
    );
    res.status(201).json({ message: 'Availability updated successfully', availability: result.rows[0] });
    broadcastUpdate('availability_added', result.rows[0]); // Broadcast update
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.put('/api/availability/:id', async (req, res) => {
  const { id } = req.params;
  const { doctor_id, date, is_available, unavailability_reason } = req.body;

  if (!doctor_id || !date || is_available === undefined) {
    return res.status(400).json({ error: 'Doctor ID, date, and availability status are required' });
  }

  try {
    const result = await pool.query(
      `UPDATE doctor_availability SET doctor_id = $1, date = $2, is_available = $3,
       unavailability_reason = $4 WHERE id = $5 RETURNING *`,
      [doctor_id, date, is_available, unavailability_reason || null, id]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Availability record not found' });
    }

    res.json({ message: 'Availability updated successfully', availability: result.rows[0] });
    broadcastUpdate('availability_updated', result.rows[0]); // Broadcast update
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.delete('/api/availability/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const result = await pool.query('DELETE FROM doctor_availability WHERE id = $1', [id]);
    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Availability record not found' });
    }
    res.json({ message: 'Availability record deleted successfully' });
    broadcastUpdate('availability_deleted', { id: parseInt(id) }); // Broadcast update
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------- BEDS ----------
app.get('/api/beds', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM beds ORDER BY bed_type');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/beds', async (req, res) => {
  const { bed_type, total_count, available_count } = req.body;

  if (!bed_type || !total_count || available_count === undefined) {
    return res.status(400).json({ error: 'Bed type, total count, and available count are required' });
  }

  try {
    // Check if bed type already exists
    const existingBed = await pool.query('SELECT * FROM beds WHERE bed_type = $1', [bed_type]);

    if (existingBed.rows.length > 0) {
      // Update existing bed type
      const result = await pool.query(
        'UPDATE beds SET total_count = $1, available_count = $2 WHERE bed_type = $3 RETURNING *',
        [total_count, available_count, bed_type]
      );
      res.json({ message: 'Bed information updated successfully', bed: result.rows[0] });
      broadcastUpdate('bed_updated', result.rows[0]); // Broadcast update
    } else {
      // Insert new bed type
      const result = await pool.query(
        'INSERT INTO beds (bed_type, total_count, available_count) VALUES ($1, $2, $3) RETURNING *',
        [bed_type, total_count, available_count]
      );
      res.status(201).json({ message: 'Bed information added successfully', bed: result.rows[0] });
      broadcastUpdate('bed_added', result.rows[0]); // Broadcast update
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.put('/api/beds/:id', async (req, res) => {
  const { id } = req.params;
  const { bed_type, total_count, available_count } = req.body;

  if (!bed_type || !total_count || available_count === undefined) {
    return res.status(400).json({ error: 'Bed type, total count, and available count are required' });
  }

  try {
    const result = await pool.query(
      'UPDATE beds SET bed_type = $1, total_count = $2, available_count = $3 WHERE id = $4 RETURNING *',
      [bed_type, total_count, available_count, id]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Bed record not found' });
    }
    res.json({ message: 'Bed information updated successfully', bed: result.rows[0] });
    broadcastUpdate('bed_updated', result.rows[0]); // Broadcast update
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.delete('/api/beds/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const result = await pool.query('DELETE FROM beds WHERE bed_type = $1', [id]);
    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Bed record not found' });
    }
    res.json({ message: 'Bed record deleted successfully' });
    broadcastUpdate('bed_deleted', { bed_type: id }); // Broadcast update
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------- BED BOOKINGS ----------
app.get('/api/bed-booking', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT bb.*, b.bed_type
      FROM bed_bookings bb
      JOIN beds b ON bb.bed_id = b.id
      ORDER BY bb.booking_date DESC
    `);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/bed-booking', async (req, res) => {
  const { bed_id, status } = req.body;

  if (!bed_id || !status) {
    return res.status(400).json({ error: 'Bed ID and status are required' });
  }

  try {
    const bedCheck = await pool.query('SELECT available_count FROM beds WHERE id = $1', [bed_id]);
    if (bedCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Bed type not found' });
    }
    if (bedCheck.rows[0].available_count <= 0 && status === 'Confirmed') {
      return res.status(400).json({ error: 'No beds available for this type' });
    }

    const result = await pool.query(
      `INSERT INTO bed_bookings (bed_id, status, booking_date) VALUES ($1, $2, NOW()) RETURNING *`,
      [bed_id, status]
    );

    if (status === 'Confirmed') {
      await pool.query(
        'UPDATE beds SET available_count = available_count - 1 WHERE id = $1',
        [bed_id]
      );
    }
    res.status(201).json({ message: 'Booking created successfully', booking: result.rows[0] });
    broadcastUpdate('bed_booking_added', result.rows[0]); // Broadcast update
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.delete('/api/bed-booking/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const result = await pool.query('DELETE FROM bed_bookings WHERE id = $1', [id]);
    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Booking not found' });
    }
    res.json({ message: 'Booking deleted successfully' });
    broadcastUpdate('bed_booking_deleted', { id: parseInt(id) }); // Broadcast update
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------- HOSPITAL INFO ----------
app.get('/api/hospital-info', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM hospital_info LIMIT 1');
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Hospital information not found' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.post('/api/hospital-info', async (req, res) => {
  const { name, address, landmark, staff_count, contact_number, appointment_booking_hours } = req.body;

  if (!name || !address || !contact_number) {
    return res.status(400).json({ error: 'Name, address, and contact number are required' });
  }

  try {
    const existingInfo = await pool.query('SELECT id FROM hospital_info LIMIT 1');

    if (existingInfo.rows.length > 0) {
      const id = existingInfo.rows[0].id;
      const result = await pool.query(
        `UPDATE hospital_info SET name = $1, address = $2, landmark = $3, staff_count = $4, contact_number = $5, appointment_booking_hours = $7 WHERE id = $6 RETURNING *`,
        [name, address, landmark || null, staff_count || null, contact_number, id, appointment_booking_hours || null]
      );
      res.json({ message: 'Hospital information updated successfully', hospital: result.rows[0] });
      broadcastUpdate('hospital_info_updated', result.rows[0]); // Broadcast update
    } else {
      const result = await pool.query(
        'INSERT INTO hospital_info (name, address, landmark, staff_count, contact_number, appointment_booking_hours) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
        [name, address, landmark || null, staff_count || null, contact_number, appointment_booking_hours || null]
      );
      res.status(201).json({ message: 'Hospital information added successfully', hospital: result.rows[0] });
      broadcastUpdate('hospital_info_added', result.rows[0]); // Broadcast update
    }
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

app.delete('/api/hospital-info/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const result = await pool.query('DELETE FROM hospital_info WHERE id = $1', [id]);
    if (result.rowCount === 0) {
      return res.status(404).json({ error: 'Hospital information not found' });
    }
    res.json({ message: 'Hospital information deleted successfully' });
    broadcastUpdate('hospital_info_deleted', { id: parseInt(id) }); // Broadcast update
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------- DASHBOARD STATS ----------
app.get('/api/dashboard-stats', async (req, res) => {
  try {
    const totalDoctors = await pool.query("SELECT COUNT(*) FROM doctors");
    const totalBookings = await pool.query("SELECT COUNT(*) FROM bed_bookings");
    const pendingBookingsResult = await pool.query("SELECT COUNT(*) FROM bed_bookings WHERE status = 'Pending'");
    const pendingBookings = parseInt(pendingBookingsResult.rows[0].count);

    const availableBedsResult = await pool.query('SELECT COALESCE(SUM(available_count), 0) as total FROM beds');
    const availableBeds = parseInt(availableBedsResult.rows[0].total);

    const todayDate = new Date().toISOString().split('T')[0];
    const availableDoctorsToday = await pool.query(
      "SELECT COUNT(*) FROM doctor_availability WHERE date = $1 AND is_available = true",
      [todayDate]
    );

    res.json({
      totalDoctors: parseInt(totalDoctors.rows[0].count),
      availableBeds: availableBeds,
      totalBookings: parseInt(totalBookings.rows[0].count),
      availableDoctors: parseInt(availableDoctorsToday.rows[0].count),
      pendingBookings: pendingBookings,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------- START SERVER ----------
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`✅ HTTP Server running at http://localhost:${PORT}`);
  console.log(`✅ WebSocket Server running on ws://localhost:${WS_PORT}`);
  console.log(`📊 Database...`);
});
