// Forgot your password? On the computer running BusyBee:
//   node reset-password.js you@example.com
// Sets a temporary password, prints it, and signs every other session out.
const crypto = require('crypto')
const bcrypt = require('bcryptjs')
const db = require('./db')

const email = String(process.argv[2] || '').trim().toLowerCase()

async function main() {
    if (!email) throw new Error('Usage: node reset-password.js you@example.com')
    const row = await db.getAsync(`SELECT id, name FROM users WHERE lower(email) = ?`, [email])
    if (!row) throw new Error('No account has that email.')
    const temporary = crypto.randomBytes(9).toString('base64url')
    await db.runAsync(`UPDATE users SET passwordHash = ?, sessionVersion = COALESCE(sessionVersion, 0) + 1 WHERE id = ?`,
        [await bcrypt.hash(temporary, 10), row.id])
    console.log(`Temporary password for ${row.name}: ${temporary}`)
    console.log('Sign in with it, then change it in Settings.')
}

main().catch(err => { console.error(err.message); process.exitCode = 1 }).finally(() => db.close())
