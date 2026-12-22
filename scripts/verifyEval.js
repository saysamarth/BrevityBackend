#!/usr/bin/env node
/**
 * Run the credibility score over the eval cases (test/fixtures/verify-eval.json)
 * and print each score against its expected range. Exit code 1 if any case is
 * out of range. Run after changing config/verify.json:
 *
 *   node scripts/verifyEval.js
 */
const path = require('path');
const { scoreStory } = require('../src/modules/verify/score');

const FIXTURE = path.join(__dirname, '..', 'test', 'fixtures', 'verify-eval.json');

function runEval(fixture = require(FIXTURE)) {
    const now = new Date(fixture.now);
    return fixture.cases.map((c) => {
        const story = { ...c.story, firstSeen: new Date(now.getTime() - (c.story.firstSeenHoursAgo || 0) * 3600e3) };
        const v = scoreStory(story, c.members, { now });
        const codes = v.reasons.map((r) => r.code);
        const problems = [];
        if (v.score < c.expect.min || v.score > c.expect.max) problems.push(`score ${v.score} not in ${c.expect.min}-${c.expect.max}`);
        if (c.expect.label && v.label !== c.expect.label) problems.push(`label ${v.label}, expected ${c.expect.label}`);
        for (const r of c.expect.reasons || []) if (!codes.includes(r)) problems.push(`missing reason ${r}`);
        return { name: c.name, score: v.score, label: v.label, level: v.level, reasons: codes, problems };
    });
}

if (require.main === module) {
    const results = runEval();
    for (const r of results) {
        console.log(`${r.problems.length ? 'FAIL' : ' ok '} ${String(r.score).padStart(3)}% ${r.label.padEnd(8)} ${r.name}${r.problems.length ? `\n       ${r.problems.join('; ')}` : ''}`);
    }
    const failed = results.filter((r) => r.problems.length).length;
    console.log(`\n${results.length - failed}/${results.length} cases in range`);
    process.exit(failed ? 1 : 0);
}

module.exports = { runEval };
