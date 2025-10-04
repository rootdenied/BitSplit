// server.js - Fastify Backend (New and Fully Working with Enhanced Error Handling)

// Import necessary Fastify modules
const fastify = require('fastify')({ logger: true }); // Fastify instance with built-in logger
const { Pool } = require('pg');                         // pg for PostgreSQL database connectivity
const path = require('path');                           // Node.js path module for resolving file paths

const dotenv = require('dotenv');
dotenv.config();
// Node.js path module for resolving file paths
const { DB_USER, DB_HOST, DB_NAME, DB_PASSWORD, DB_PORT } = process.env;

// Register @fastify/cors plugin to enable Cross-Origin Resource Sharing
// This allows your HTML page to fetch data from this server.
fastify.register(require('@fastify/cors'), {
    origin: '*', // Allows requests from any origin (for development convenience)
    methods: ['GET'], // Specifies allowed HTTP methods for CORS requests
});

// Register @fastify/static plugin to serve static files.
// This will serve your index.html and any other static assets from the current directory.
fastify.register(require('@fastify/static'), {
    root: path.join(__dirname), // Serve files from the directory where server.js resides
    prefix: '/', // Files will be accessible at the root URL (e.g., http://localhost:3000/index.html)
});

// PostgreSQL database configuration
// !!! IMPORTANT: YOU MUST UPDATE THESE WITH YOUR ACTUAL POSTGRESQL CREDENTIALS !!!
const pool = new Pool({
    user: DB_USER || 'postgres',
    host: DB_HOST || 'localhost',
    database: DB_NAME || 'saraswati_hospital',
    password: DB_PASSWORD || 'root',
    port: DB_PORT || 5432,
});

// Verify PostgreSQL connection when the Fastify server is ready to listen
fastify.addHook('onReady', async () => {
    try {
        const client = await pool.connect();
        console.log('Successfully connected to PostgreSQL database!');
        client.release(); // Release the client back to the pool
    } catch (err) {
        // Log a detailed error if the database connection fails
        console.error('Error connecting to PostgreSQL database on server start:', err.stack);
        // Optionally, exit the process if a database connection is critical for the application
        // process.exit(1); // Keep this commented out unless you want the server to exit if DB fails
    }
});

// Define the API endpoint to get all appointments.
// This route is defined BEFORE the static file serving to ensure it takes precedence.
fastify.get('/appointments', async (request, reply) => {
    request.log.info('Server: Received request for /appointments API endpoint.'); // Log using Fastify's logger
    try {
        // --- MODIFIED SQL QUERY: NOW INCLUDES 'id' ---
        const result = await pool.query(`
  SELECT 
    id, 
    customername, 
    customerdob, 
    customergender, 
    customercontact, 
    customerreason, 
    customerdate_time 
  FROM customer_details
`); request.log.info(`Server: Fetched ${result.rows.length} appointments from the database (including ID).`);
        reply.send(result.rows); // Send the query results as a JSON array
    } catch (err) {
        request.log.error('Server: Error executing query for /appointments:', err.stack);
        // Send a 500 Internal Server Error response if the query fails
        reply.status(500).send({ error: 'Failed to retrieve appointments from the database.' });
    }
});

// --- Server Startup Logic ---
const start = async () => {
    const port = 3000; // Fixed port for the server
    const host = 'localhost';

    try {
        // Attempt to listen on the specified port
        await fastify.listen({ port, host });
        // Log the actual port the server is listening on
        fastify.log.info(`Fastify server listening on http://${host}:${fastify.server.address().port}`);
        console.log(`Open your browser to http://localhost:${fastify.server.address().port}/index.html to view the dashboard.`);
    } catch (err) {
        // Enhanced error handling for server startup
        if (err.code === 'EADDRINUSE') {
            console.error(`\n--- SERVER STARTUP FAILED ---`);
            console.error(`Error: Port ${port} is already in use by another application or a previous server instance.`);
            console.error(`Please ensure no other programs are using port ${port}.`);
            console.error(`\nSuggested actions:`);
            console.error(`1. Close any other terminals or applications that might be running on port ${port}.`);
            console.error(`2. In your terminal, press Ctrl + C multiple times to stop any lingering Node.js processes.`);
            console.error(`3. If the issue persists (Windows): Open Task Manager -> Details tab, find 'node.exe' processes and end task.`);
            console.error(`4. If the issue persists (Mac/Linux): Run 'lsof -i :${port}' in your terminal to find the process ID, then 'kill -9 <PID>'.`);
            console.error(`\nAfter freeing the port, try running 'node server.js' again.`);
            console.error(`--- END OF ERROR MESSAGE ---\n`);
        } else {
            // Log full error details for any other type of startup failure
            console.error('Failed to start Fastify server due to an unexpected error:');
            console.error('Error message:', err.message);
            console.error('Error code:', err.code);
            console.error('Stack trace:', err.stack);
        }
        process.exit(1); // Exit the process with an error code upon failure
    }
};

// Call the start function to run the Fastify server
start();
