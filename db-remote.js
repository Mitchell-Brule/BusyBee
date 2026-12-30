// db-remote.js - the parts of the sqlite3 API BusyBee uses, on top of libSQL,
// so the data can live in a hosted (Turso) database. Free hosts throw their
// disk away on every restart. Statements run one at a time, in the order they
// were asked for, which is what db.serialize() gave us with sqlite3.
const { createClient } = require('@libsql/client')

function open({ url, authToken }, ready) {
    const client = createClient({ url, authToken, intMode: 'number' })
    let queue = Promise.resolve()

    const clean = (args) => args.map(v => v === undefined ? null : v)
    // Callbacks run after the statement and outside the queue's own promise, so
    // one that throws does not stall the statements behind it.
    function enqueue(work, done) {
        queue = queue.then(work).then(
            (value) => { setImmediate(done, null, value) },
            (err) => { setImmediate(done, err) })
    }
    // (sql, params?, callback?) with params as a list or left out
    function parse(params, callback) {
        if (typeof params === 'function') return [[], params]
        return [params === undefined ? [] : [].concat(params), callback]
    }
    const rows = (result) => result.rows.map(row => Object.fromEntries(result.columns.map((name, i) => [name, row[i]])))
    const meta = (result) => ({ lastID: Number(result.lastInsertRowid || 0), changes: result.rowsAffected })
    const unhandled = (err) => { if (err) console.error('Database error:', err.message) }
    const execute = (sql, args) => client.execute({ sql, args: clean(args) })

    const db = {
        run(sql, params, callback) {
            const [args, cb] = parse(params, callback)
            enqueue(() => execute(sql, args), (err, result) => {
                if (!cb) return unhandled(err)
                cb.call(err ? {} : meta(result), err)
            })
            return db
        },
        get(sql, params, callback) {
            const [args, cb] = parse(params, callback)
            enqueue(() => execute(sql, args), (err, result) => err ? cb(err) : cb(null, rows(result)[0]))
            return db
        },
        all(sql, params, callback) {
            const [args, cb] = parse(params, callback)
            enqueue(() => execute(sql, args), (err, result) => err ? cb(err) : cb(null, rows(result)))
            return db
        },
        serialize(fn) { fn() },
        // Rows are collected and sent together: one round trip, all or nothing.
        prepare(sql) {
            const pending = []
            return {
                run(...given) {
                    const callback = typeof given[given.length - 1] === 'function' ? given.pop() : null
                    const args = given.length === 1 && Array.isArray(given[0]) ? given[0] : given
                    pending.push({ args, callback })
                },
                finalize(done) {
                    const batch = pending.splice(0)
                    enqueue(() => batch.length ? client.batch(batch.map(p => ({ sql, args: clean(p.args) })), 'write') : null, (err) => {
                        batch.forEach(p => p.callback ? p.callback(err) : unhandled(err))
                        if (done) done()
                    })
                }
            }
        },
        close(callback) {
            enqueue(() => client.close(), (err) => { if (callback) callback(err) })
        }
    }

    enqueue(() => client.execute('SELECT 1'), (err) => ready && ready(err))
    return db
}

module.exports = { open }
