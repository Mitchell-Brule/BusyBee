// Test helper, loaded with `node -r`: calendar links are answered from the file
// named in FAKE_ICS_FILE instead of the internet. Never loaded by the app.
const fs = require('fs')
const { Readable } = require('stream')
const { EventEmitter } = require('events')
const { transport } = require('./calendarLinks')

transport.get = (url, options, onResponse) => {
    const req = new EventEmitter()
    setImmediate(() => {
        const ok = fs.existsSync(process.env.FAKE_ICS_FILE)
        const body = ok ? fs.readFileSync(process.env.FAKE_ICS_FILE) : Buffer.from('gone')
        const res = Readable.from([body])
        res.statusCode = ok ? 200 : 404
        res.headers = {}
        onResponse(res)
    })
    return req
}
