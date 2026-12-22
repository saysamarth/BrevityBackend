const test = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcryptjs');

// The controller sends mail; stub it so the tests never touch the network.
const emailPath = require.resolve('../src/shared/email.service');
const sent = [];
require.cache[emailPath] = { id: emailPath, filename: emailPath, loaded: true, exports: { sendEmail: async (m) => { sent.push(m); } } };

const User = require('../src/modules/users/user.model');
const { verifyResetOtp, resetPassword } = require('../src/modules/auth/auth.controller');

// A user whose reset code is 123456, without touching a database.
async function userWithCode(over = {}) {
    const u = new User({ email: 'a@b.com', displayName: 'A', password: 'secret123' });
    u.passwordResetToken = await bcrypt.hash('123456', 4);
    u.passwordResetExpires = Date.now() + 60_000;
    u.passwordResetAttempts = 0;
    u.saves = 0;
    u.save = async () => { u.saves++; };
    Object.assign(u, over);
    return u;
}

function call(handler, body, user) {
    const original = User.findOne;
    User.findOne = async () => user;
    const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    return handler({ body }, res).then(() => res).finally(() => { User.findOne = original; });
}

test('checkPasswordResetToken: right code is ok and not consumed', async () => {
    const u = await userWithCode();
    assert.equal(await u.checkPasswordResetToken('123456'), 'ok');
    assert.equal(await u.checkPasswordResetToken('123456'), 'ok');
    assert.ok(u.passwordResetToken, 'checking must not use up the code');
    assert.equal(u.passwordResetAttempts, 0);
});

test('checkPasswordResetToken: wrong guesses are counted, then the code locks', async () => {
    const u = await userWithCode();
    for (let i = 1; i <= 5; i++) {
        assert.equal(await u.checkPasswordResetToken('000000'), 'invalid');
        assert.equal(u.passwordResetAttempts, i);
    }
    // Even the right code no longer works after 5 wrong tries.
    assert.equal(await u.checkPasswordResetToken('123456'), 'locked');
});

test('checkPasswordResetToken: expired or missing codes', async () => {
    assert.equal(await (await userWithCode({ passwordResetExpires: Date.now() - 1 })).checkPasswordResetToken('123456'), 'expired');
    assert.equal(await (await userWithCode({ passwordResetToken: undefined })).checkPasswordResetToken('123456'), 'invalid');
});

test('generatePasswordResetToken resets the attempt counter', async () => {
    const u = await userWithCode({ passwordResetAttempts: 4 });
    const raw = await u.generatePasswordResetToken();
    assert.match(raw, /^\d{6}$/);
    assert.equal(u.passwordResetAttempts, 0);
});

test('POST verify-reset-otp: 200 for a good code, 400 and a saved count for a bad one', async () => {
    const u = await userWithCode();
    let res = await call(verifyResetOtp, { email: 'a@b.com', token: '123456' }, u);
    assert.equal(res.code, 200);
    assert.equal(res.body.success, true);
    assert.equal(u.saves, 0);

    res = await call(verifyResetOtp, { email: 'a@b.com', token: '654321' }, u);
    assert.equal(res.code, 400);
    assert.equal(res.body.message, 'Invalid or expired password reset token');
    assert.equal(u.passwordResetAttempts, 1);
    assert.equal(u.saves, 1);
});

test('POST verify-reset-otp: validates input and unknown users', async () => {
    assert.equal((await call(verifyResetOtp, { email: 'a@b.com' }, null)).code, 400);
    assert.equal((await call(verifyResetOtp, { email: 'x@y.com', token: '123456' }, null)).code, 404);
});

test('POST verify-reset-otp: a locked code says to request a new one', async () => {
    const u = await userWithCode({ passwordResetAttempts: 5 });
    const res = await call(verifyResetOtp, { email: 'a@b.com', token: '123456' }, u);
    assert.equal(res.code, 400);
    assert.match(res.body.message, /request a new code/);
});

test('POST reset-password: wrong code is counted too, right code resets and clears', async () => {
    const u = await userWithCode();
    let res = await call(resetPassword, { email: 'a@b.com', token: '000000', newPassword: 'newsecret1' }, u);
    assert.equal(res.code, 400);
    assert.equal(u.passwordResetAttempts, 1);

    res = await call(resetPassword, { email: 'a@b.com', token: '123456', newPassword: 'newsecret1' }, u);
    assert.equal(res.code, 200);
    assert.equal(sent.length, 1);
    assert.equal(u.passwordResetToken, undefined);
    assert.equal(u.passwordResetAttempts, 0);
});
