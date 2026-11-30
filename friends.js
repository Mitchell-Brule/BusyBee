// friends.js - friendship is two directional rows (A->B and B->A). A
// person only becomes visible to the other once BOTH rows exist, i.e. the
// invited person accepted.
const MUTUAL_SQL = `SELECT 1 FROM friends f1 JOIN friends f2
    ON f2.user_id = f1.friend_id AND f2.friend_id = f1.user_id
    WHERE f1.user_id = ? AND f1.friend_id = ?`;

async function areFriends(db, a, b) {
    return !!(await db.getAsync(MUTUAL_SQL, [a, b]));
}

async function mutualFriendIds(db, userId) {
    const rows = await db.allAsync(
        `SELECT f1.friend_id AS id FROM friends f1 JOIN friends f2
         ON f2.user_id = f1.friend_id AND f2.friend_id = f1.user_id WHERE f1.user_id = ?`, [userId]);
    return rows.map(r => r.id);
}

module.exports = { areFriends, mutualFriendIds };
