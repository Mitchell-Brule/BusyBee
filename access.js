// access.js - where a request comes from, and what that lets it do.
//   'computer' - a browser or the extension on the PC running BusyBee
//   'network'  - another device connecting straight in over the home network
//   'internet' - anything else: a tunnel, a proxy or a public address
const net = require('net')
const os = require('os')
const crypto = require('crypto')

const privateAddresses = new net.BlockList()
for (const [address, bits] of [['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['169.254.0.0', 16], ['100.64.0.0', 10]]) {
    privateAddresses.addSubnet(address, bits, 'ipv4')
}
privateAddresses.addAddress('::1', 'ipv6')
privateAddresses.addSubnet('fc00::', 7, 'ipv6')
privateAddresses.addSubnet('fe80::', 10, 'ipv6')

const plain = (ip) => String(ip || '').replace(/^::ffff:(?=\d+\.)/i, '').replace(/%.*$/, '')
const isPrivate = (ip) => net.isIP(ip) > 0 && privateAddresses.check(ip, net.isIP(ip) === 6 ? 'ipv6' : 'ipv4')
// Home and campus networks do not all use private addresses (this PC has had a
// public one), so a device on one of the PC's own subnets counts as nearby too.
function isNearby(ip) {
    if (isPrivate(ip)) return true
    if (!net.isIP(ip)) return false
    const mine = new net.BlockList()
    for (const i of Object.values(os.networkInterfaces()).flat()) {
        if (i.internal || !i.cidr) continue
        const [address, bits] = i.cidr.split('/')
        if (Number(bits) >= 16) mine.addSubnet(address, Number(bits), net.isIP(address) === 6 ? 'ipv6' : 'ipv4')
    }
    return mine.check(ip, net.isIP(ip) === 6 ? 'ipv6' : 'ipv4')
}
const isLoopback = (ip) => ip === '::1' || (net.isIP(ip) === 4 && ip.startsWith('127.'))

// Tunnels and reverse proxies add at least one of these, and a visitor cannot
// take one off again.
const PROXY_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'forwarded', 'via',
    'cf-connecting-ip', 'cf-ray', 'true-client-ip', 'tailscale-funnel-request']

function hostName(header) {
    const h = String(header || '').toLowerCase()
    return h.startsWith('[') ? h.slice(1, h.indexOf(']')) : h.split(':')[0]
}
// A name or address that only means something inside the house.
function isHomeName(name) {
    if (net.isIP(name)) return isNearby(name)
    return name !== '' && (!name.includes('.') || /\.(local|lan|home|internal|localdomain|home\.arpa)$/.test(name))
}

// On a hosted copy nobody is "at this computer".
const isPublicSite = () => process.env.PUBLIC_SITE === '1'

function zoneOf(req) {
    if (isPublicSite()) return 'internet'
    const peer = plain(req.socket.remoteAddress)
    const host = hostName(req.headers.host)
    if (PROXY_HEADERS.some(h => h in req.headers) || !isNearby(peer) || !isHomeName(host)) return 'internet'
    return isLoopback(peer) && (host === 'localhost' || isLoopback(host)) ? 'computer' : 'network'
}
const isThisComputer = (req) => zoneOf(req) === 'computer'

// What rate limits count by. req.ip believes X-Forwarded-For only from a proxy
// on this computer (see "trust proxy"), and then only the entry that proxy
// added. One IPv6 customer owns a whole /64, so that counts as one visitor.
function visitorNet(req) {
    // Render sits behind Cloudflare, which sets this header itself.
    const ip = plain((isPublicSite() && req.headers['cf-connecting-ip']) || req.ip || req.socket.remoteAddress)
    if (net.isIP(ip) !== 6) return ip
    const [head, tail] = ip.split('::')
    const groups = head ? head.split(':') : []
    if (tail !== undefined) {
        const rest = tail ? tail.split(':') : []
        groups.push(...Array(Math.max(0, 8 - groups.length - rest.length)).fill('0'), ...rest)
    }
    return groups.slice(0, 4).map(g => parseInt(g, 16).toString(16)).join(':') + '::/64'
}
// Stored with booking requests instead of the address itself.
const netTag = (req, secret) => crypto.createHmac('sha256', secret).update(visitorNet(req)).digest('hex').slice(0, 16)

// All a visitor from the internet needs to book a time.
const BOOKING_ONLY = [
    ['GET', /^\/book\/[a-f0-9]{32}$/],
    ['GET', /^\/api\/public\/[a-f0-9]{32}\/slots$/],
    ['POST', /^\/api\/public\/[a-f0-9]{32}\/request$/],
    ['GET', /^\/app\.css$/],
    ['GET', /^\/icons\/[\w-]+\.png$/]
]
// REMOTE_APP=1 opens the whole app (sign-in still required) to the internet.
function gate({ remoteApp }) {
    return (req, res, next) => {
        if (remoteApp || zoneOf(req) !== 'internet') return next()
        const method = req.method === 'HEAD' ? 'GET' : req.method
        if (BOOKING_ONLY.some(([m, path]) => m === method && path.test(req.path))) return next()
        res.status(404).json({ error: 'Only booking links work from here.' })
    }
}

module.exports = { zoneOf, isThisComputer, isNearby, visitorNet, netTag, gate }
