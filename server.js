const express = require('express');
const mysql = require('mysql2/promise');
const cors = require('cors');
const crypto = require('crypto');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// 1. Database Connection (Works on both Localhost and Aiven Cloud)
const pool = mysql.createPool({
    host: process.env.DB_HOST || '127.0.0.1',
    port: process.env.DB_PORT || 3306,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'heal',
    ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : undefined,
    waitForConnections: true,
    connectionLimit: 10
});

// 2. Automatically Create All 6 Tables on Startup
async function initDatabase() {
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS users (
                user_id INT AUTO_INCREMENT PRIMARY KEY,
                name VARCHAR(100) NOT NULL,
                phone VARCHAR(20) NOT NULL UNIQUE,
                password_hash VARCHAR(255) NOT NULL,
                is_donor BOOLEAN DEFAULT FALSE,
                is_receiver BOOLEAN DEFAULT FALSE,
                city VARCHAR(100) NOT NULL,
                locality VARCHAR(100) NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS donations (
                donation_id INT AUTO_INCREMENT PRIMARY KEY,
                donor_id INT NOT NULL,
                food_item VARCHAR(150) NOT NULL,
                category VARCHAR(50) NOT NULL,
                quantity DECIMAL(10,2) NOT NULL,
                unit VARCHAR(30) NOT NULL,
                serves INT NOT NULL,
                city VARCHAR(100) NOT NULL,
                pickup_area VARCHAR(150) NOT NULL,
                landmark VARCHAR(150),
                prepared_at DATETIME NOT NULL,
                consume_before DATETIME NOT NULL,
                description TEXT,
                status ENUM('AVAILABLE', 'BOOKED', 'COMPLETED') DEFAULT 'AVAILABLE',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (donor_id) REFERENCES users(user_id) ON DELETE CASCADE
            )
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS food_requests (
                request_id INT AUTO_INCREMENT PRIMARY KEY,
                requester_id INT NOT NULL,
                fulfilled_by_user_id INT NULL,
                food_needed VARCHAR(150) NOT NULL,
                category VARCHAR(50) NOT NULL,
                quantity_needed DECIMAL(10,2) NOT NULL,
                unit VARCHAR(30) NOT NULL,
                city VARCHAR(100) NOT NULL,
                area VARCHAR(150) NOT NULL,
                status ENUM('OPEN', 'MATCHED', 'FULFILLED') DEFAULT 'OPEN',
                taken_at DATETIME NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (requester_id) REFERENCES users(user_id) ON DELETE CASCADE,
                FOREIGN KEY (fulfilled_by_user_id) REFERENCES users(user_id) ON DELETE SET NULL
            )
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS donation_request_matches (
                donation_id INT NOT NULL,
                request_id INT NOT NULL,
                matched_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (donation_id, request_id),
                FOREIGN KEY (donation_id) REFERENCES donations(donation_id) ON DELETE CASCADE,
                FOREIGN KEY (request_id) REFERENCES food_requests(request_id) ON DELETE CASCADE
            )
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS bookings (
                booking_id INT AUTO_INCREMENT PRIMARY KEY,
                receiver_id INT NOT NULL,
                donation_id INT NOT NULL,
                request_id INT NULL,
                booking_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                expires_at DATETIME NOT NULL,
                status ENUM('PENDING', 'APPROVED', 'REJECTED', 'COMPLETED') DEFAULT 'PENDING',
                responded_at DATETIME NULL,
                closed_at DATETIME NULL,
                FOREIGN KEY (receiver_id) REFERENCES users(user_id) ON DELETE CASCADE,
                FOREIGN KEY (donation_id) REFERENCES donations(donation_id) ON DELETE CASCADE,
                FOREIGN KEY (request_id) REFERENCES food_requests(request_id) ON DELETE SET NULL
            )
        `);
        await pool.query(`
            CREATE TABLE IF NOT EXISTS notifications (
                notification_id INT AUTO_INCREMENT PRIMARY KEY,
                user_id INT NOT NULL,
                donation_id INT NULL,
                booking_id INT NULL,
                request_id INT NULL,
                type VARCHAR(50) NOT NULL,
                message TEXT NOT NULL,
                is_read BOOLEAN DEFAULT FALSE,
                dedupe_key VARCHAR(150) UNIQUE,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE CASCADE,
                FOREIGN KEY (donation_id) REFERENCES donations(donation_id) ON DELETE SET NULL,
                FOREIGN KEY (booking_id) REFERENCES bookings(booking_id) ON DELETE SET NULL,
                FOREIGN KEY (request_id) REFERENCES food_requests(request_id) ON DELETE SET NULL
            )
        `);
        console.log('All 6 HUNGER HEAL tables are ready!');
    } catch (err) {
        console.error('Database table init error:', err.message);
    }
}

async function createNotification(conn, { user_id, donation_id = null, booking_id = null, request_id = null, type, message }) {
    const dedupe_key = `${type}_${user_id}_${donation_id || 0}_${booking_id || 0}_${request_id || 0}_${Date.now()}_${Math.random()}`;
    await conn.query(
        `INSERT INTO notifications (user_id, donation_id, booking_id, request_id, type, message, dedupe_key)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [user_id, donation_id, booking_id, request_id, type, message, dedupe_key]
    );
}

// 3. Auto-Delete Expired Orders
async function purgeExpiredOrders() {
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const [expiredBookings] = await conn.query(`
            SELECT b.booking_id, b.receiver_id, b.donation_id, b.request_id,
                   d.food_item, d.donor_id, u.name AS receiver_name
            FROM bookings b
            JOIN donations d ON b.donation_id = d.donation_id
            JOIN users u ON b.receiver_id = u.user_id
            WHERE b.expires_at <= NOW() AND b.status != 'COMPLETED'
        `);

        for (const exp of expiredBookings) {
            await conn.query('DELETE FROM bookings WHERE booking_id = ?', [exp.booking_id]);
            await conn.query("UPDATE donations SET status = 'AVAILABLE' WHERE donation_id = ?", [exp.donation_id]);
            if (exp.request_id) {
                await conn.query("UPDATE food_requests SET status = 'OPEN' WHERE request_id = ?", [exp.request_id]);
            }
            await createNotification(conn, {
                user_id: exp.receiver_id,
                donation_id: exp.donation_id,
                type: 'BOOKING_AUTO_DELETED',
                message: `Your booking for "${exp.food_item}" expired and was automatically deleted.`
            });
            await createNotification(conn, {
                user_id: exp.donor_id,
                donation_id: exp.donation_id,
                type: 'DONATION_RELISTED',
                message: `Order booked by ${exp.receiver_name} for "${exp.food_item}" expired and was removed.`
            });
        }

        await conn.query("DELETE FROM donations WHERE consume_before <= NOW() AND status = 'AVAILABLE'");
        await conn.commit();
    } catch (err) {
        await conn.rollback();
    } finally {
        conn.release();
    }
}

setInterval(purgeExpiredOrders, 30000);

// 4. API Routes
app.get('/api/stats', async (req, res) => {
    try {
        await purgeExpiredOrders();
        const [[{ totalUsers }]] = await pool.query('SELECT COUNT(*) AS totalUsers FROM users');
        const [[{ totalDonations }]] = await pool.query('SELECT COUNT(*) AS totalDonations FROM donations');
        const [[{ totalMeals }]] = await pool.query('SELECT IFNULL(SUM(serves), 0) AS totalMeals FROM donations');
        const [[{ openRequests }]] = await pool.query("SELECT COUNT(*) AS openRequests FROM food_requests WHERE status = 'OPEN'");
        const [[{ activeBookings }]] = await pool.query('SELECT COUNT(*) AS activeBookings FROM bookings');
        const [[{ unreadNotifs }]] = await pool.query('SELECT COUNT(*) AS unreadNotifs FROM notifications WHERE is_read = FALSE');
        res.json({ totalUsers, totalDonations, totalMeals, openRequests, activeBookings, unreadNotifs });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/users', async (req, res) => {
    try {
        const [rows] = await pool.query('SELECT user_id, name, phone, is_donor, is_receiver, city, locality, created_at FROM users ORDER BY created_at DESC');
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/users', async (req, res) => {
    try {
        const { name, phone, password, is_donor, is_receiver, city, locality } = req.body;
        if (!name || !phone || !password || !city || !locality) {
            return res.status(400).json({ error: 'All fields are required.' });
        }
        const password_hash = crypto.createHash('sha256').update(password).digest('hex');
        await pool.query(
            'INSERT INTO users (name, phone, password_hash, is_donor, is_receiver, city, locality) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [name, phone, password_hash, Boolean(is_donor), Boolean(is_receiver), city, locality]
        );
        res.status(201).json({ message: 'User saved to database!' });
    } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') return res.status(400).json({ error: 'Phone number already registered!' });
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/donations', async (req, res) => {
    try {
        await purgeExpiredOrders();
        const [rows] = await pool.query(`SELECT d.*, donor.name AS donor_name, donor.phone AS donor_phone, rec.name AS booked_by_name, rec.phone AS booked_by_phone FROM donations d JOIN users donor ON d.donor_id = donor.user_id LEFT JOIN bookings b ON d.donation_id = b.donation_id LEFT JOIN users rec ON b.receiver_id = rec.user_id ORDER BY d.created_at DESC`);
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/donations', async (req, res) => {
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const { donor_id, food_item, category, quantity, unit, serves, city, pickup_area, landmark, prepared_at, consume_before, description } = req.body;
        const [result] = await conn.query(
            `INSERT INTO donations (donor_id, food_item, category, quantity, unit, serves, city, pickup_area, landmark, prepared_at, consume_before, description) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [donor_id, food_item, category, quantity, unit, serves, city, pickup_area, landmark, prepared_at, consume_before, description]
        );
        await createNotification(conn, {
            user_id: donor_id,
            donation_id: result.insertId,
            type: 'DONATION_POSTED',
            message: `Your donation "${food_item}" (${serves} servings) in ${city} is live!`
        });
        await conn.commit();
        res.status(201).json({ message: 'Donation published & saved!' });
    } catch (err) {
        await conn.rollback();
        res.status(500).json({ error: err.message });
    } finally {
        conn.release();
    }
});

app.get('/api/requests', async (req, res) => {
    try {
        const [rows] = await pool.query(`SELECT r.*, req_user.name AS requester_name, req_user.phone AS requester_phone, ful_user.name AS fulfilled_by_name FROM food_requests r JOIN users req_user ON r.requester_id = req_user.user_id LEFT JOIN users ful_user ON r.fulfilled_by_user_id = ful_user.user_id ORDER BY r.created_at DESC`);
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/requests', async (req, res) => {
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const { requester_id, food_needed, category, quantity_needed, unit, city, area } = req.body;
        const [result] = await conn.query(
            'INSERT INTO food_requests (requester_id, food_needed, category, quantity_needed, unit, city, area) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [requester_id, food_needed, category, quantity_needed, unit, city, area]
        );
        await createNotification(conn, {
            user_id: requester_id,
            request_id: result.insertId,
            type: 'REQUEST_POSTED',
            message: `Food request for "${food_needed}" (${quantity_needed} ${unit}) in ${area} is active.`
        });
        await conn.commit();
        res.status(201).json({ message: 'Food request saved!' });
    } catch (err) {
        await conn.rollback();
        res.status(500).json({ error: err.message });
    } finally {
        conn.release();
    }
});

app.patch('/api/requests/:id/fulfill', async (req, res) => {
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const requestId = req.params.id;
        const { fulfilled_by_user_id } = req.body;
        const [[requestRow]] = await conn.query('SELECT * FROM food_requests WHERE request_id = ?', [requestId]);
        if (!requestRow) return res.status(404).json({ error: 'Request not found' });

        await conn.query("UPDATE food_requests SET status = 'FULFILLED', fulfilled_by_user_id = ?, taken_at = NOW() WHERE request_id = ?", [fulfilled_by_user_id, requestId]);
        await createNotification(conn, {
            user_id: requestRow.requester_id,
            request_id: requestId,
            type: 'REQUEST_FULFILLED',
            message: `Your food request for "${requestRow.food_needed}" was fulfilled!`
        });
        await conn.commit();
        res.json({ message: 'Request marked as FULFILLED!' });
    } catch (err) {
        await conn.rollback();
        res.status(500).json({ error: err.message });
    } finally {
        conn.release();
    }
});

app.get('/api/bookings', async (req, res) => {
    try {
        await purgeExpiredOrders();
        const [rows] = await pool.query(`SELECT b.*, rec.name AS receiver_name, rec.phone AS receiver_phone, rec.locality AS receiver_locality, d.food_item, d.serves, d.city AS donation_city, d.pickup_area, donor.name AS donor_name, donor.phone AS donor_phone, r.food_needed AS linked_request FROM bookings b JOIN users rec ON b.receiver_id = rec.user_id JOIN donations d ON b.donation_id = d.donation_id JOIN users donor ON d.donor_id = donor.user_id LEFT JOIN food_requests r ON b.request_id = r.request_id ORDER BY b.booking_date DESC`);
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/bookings', async (req, res) => {
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const { receiver_id, donation_id, request_id, expires_at } = req.body;
        const [[donation]] = await conn.query('SELECT * FROM donations WHERE donation_id = ?', [donation_id]);
        if (!donation || donation.status !== 'AVAILABLE') {
            return res.status(400).json({ error: 'This food item is no longer available.' });
        }
        const [[receiver]] = await conn.query('SELECT name FROM users WHERE user_id = ?', [receiver_id]);
        const reqId = request_id ? request_id : null;

        const [result] = await conn.query(
            "INSERT INTO bookings (receiver_id, donation_id, request_id, expires_at, status) VALUES (?, ?, ?, ?, 'PENDING')",
            [receiver_id, donation_id, reqId, expires_at]
        );
        await conn.query("UPDATE donations SET status = 'BOOKED' WHERE donation_id = ?", [donation_id]);

        if (reqId) {
            await conn.query("UPDATE food_requests SET status = 'MATCHED' WHERE request_id = ?", [reqId]);
            await conn.query('INSERT IGNORE INTO donation_request_matches (donation_id, request_id) VALUES (?, ?)', [donation_id, reqId]);
        }

        await createNotification(conn, {
            user_id: donation.donor_id,
            donation_id,
            booking_id: result.insertId,
            request_id: reqId,
            type: 'NEW_BOOKING',
            message: `${receiver.name} booked your "${donation.food_item}" donation! Auto-expires at ${new Date(expires_at).toLocaleString()}.`
        });
        await conn.commit();
        res.status(201).json({ message: `Order booked! Auto-deletes after ${new Date(expires_at).toLocaleString()}` });
    } catch (err) {
        await conn.rollback();
        res.status(500).json({ error: err.message });
    } finally {
        conn.release();
    }
});

app.patch('/api/bookings/:id/status', async (req, res) => {
    const conn = await pool.getConnection();
    try {
        await conn.beginTransaction();
        const bookingId = req.params.id;
        const { status } = req.body;
        const [[booking]] = await conn.query('SELECT * FROM bookings WHERE booking_id = ?', [bookingId]);
        if (!booking) return res.status(404).json({ error: 'Booking not found' });

        if (status === 'APPROVED') {
            await conn.query("UPDATE bookings SET status = 'APPROVED', responded_at = NOW() WHERE booking_id = ?", [bookingId]);
        } else if (status === 'REJECTED') {
            await conn.query('DELETE FROM bookings WHERE booking_id = ?', [bookingId]);
            await conn.query("UPDATE donations SET status = 'AVAILABLE' WHERE donation_id = ?", [booking.donation_id]);
        } else if (status === 'COMPLETED') {
            await conn.query("UPDATE bookings SET status = 'COMPLETED', closed_at = NOW() WHERE booking_id = ?", [bookingId]);
            await conn.query("UPDATE donations SET status = 'COMPLETED' WHERE donation_id = ?", [booking.donation_id]);
            if (booking.request_id) {
                await conn.query("UPDATE food_requests SET status = 'FULFILLED', taken_at = NOW() WHERE request_id = ?", [booking.request_id]);
            }
        }

        await createNotification(conn, {
            user_id: booking.receiver_id,
            donation_id: booking.donation_id,
            type: `BOOKING_${status}`,
            message: `Your food booking was marked as ${status}.`
        });
        await conn.commit();
        res.json({ message: status === 'REJECTED' ? 'Booking rejected & removed.' : `Booking marked as ${status}` });
    } catch (err) {
        await conn.rollback();
        res.status(500).json({ error: err.message });
    } finally {
        conn.release();
    }
});

app.get('/api/notifications', async (req, res) => {
    try {
        const [rows] = await pool.query(`SELECT n.*, u.name AS user_name, d.food_item, r.food_needed FROM notifications n JOIN users u ON n.user_id = u.user_id LEFT JOIN donations d ON n.donation_id = d.donation_id LEFT JOIN food_requests r ON n.request_id = r.request_id ORDER BY n.created_at DESC`);
        res.json(rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.patch('/api/notifications/:id/read', async (req, res) => {
    try {
        await pool.query('UPDATE notifications SET is_read = TRUE WHERE notification_id = ?', [req.params.id]);
        res.json({ message: 'Notification marked as read' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.patch('/api/notifications/read-all', async (req, res) => {
    try {
        await pool.query('UPDATE notifications SET is_read = TRUE');
        res.json({ message: 'All notifications marked as read' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
    console.log(`HUNGER HEAL server running on port ${PORT}`);
    await initDatabase();
    purgeExpiredOrders();
});
