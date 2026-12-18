CREATE DATABASE IF NOT EXISTS heal;
USE heal;

-- 1. USER Table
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
);

-- 2. DONATION Table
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
);

-- 3. FOOD_REQUEST Table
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
);

-- 4. M:N Relationship ("matches" between DONATION and FOOD_REQUEST)
CREATE TABLE IF NOT EXISTS donation_request_matches (
    donation_id INT NOT NULL,
    request_id INT NOT NULL,
    matched_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (donation_id, request_id),
    FOREIGN KEY (donation_id) REFERENCES donations(donation_id) ON DELETE CASCADE,
    FOREIGN KEY (request_id) REFERENCES food_requests(request_id) ON DELETE CASCADE
);

-- 5. BOOKING Table (Automatically deleted once expires_at passes)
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
);

-- 6. NOTIFICATION Table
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
);
