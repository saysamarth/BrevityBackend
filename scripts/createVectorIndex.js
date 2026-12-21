#!/usr/bin/env node
/**
 * Create (or update) the Atlas Vector Search index on the articles collection.
 * Safe to re-run. Usage: node scripts/createVectorIndex.js [--db <name>]
 *
 * Uses the raw createSearchIndexes/updateSearchIndex commands because the
 * bundled driver (5.x) cannot set type: "vectorSearch".
 */
require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');
const { VECTOR_INDEX_NAME, vectorIndexDefinition } = require('../src/modules/ingest/vectorIndex');

async function ensureVectorIndex(db, collection = 'articles') {
    const definition = vectorIndexDefinition();
    const existing = await db.collection(collection).listSearchIndexes(VECTOR_INDEX_NAME).toArray().catch(() => []);
    if (existing.length) {
        await db.command({ updateSearchIndex: collection, name: VECTOR_INDEX_NAME, definition });
        return 'updated';
    }
    await db.command({
        createSearchIndexes: collection,
        indexes: [{ name: VECTOR_INDEX_NAME, type: 'vectorSearch', definition }],
    });
    return 'created';
}

if (require.main === module) {
    const dbFlag = process.argv.indexOf('--db');
    const dbName = dbFlag > -1 ? process.argv[dbFlag + 1] : undefined;
    mongoose.connect(process.env.MONGODB_URI, { dbName, serverSelectionTimeoutMS: 10000 })
        .then(async () => {
            const db = mongoose.connection.db;
            if (!(await db.listCollections({ name: 'articles' }).hasNext())) await db.createCollection('articles');
            console.log(`${VECTOR_INDEX_NAME}: ${await ensureVectorIndex(db)} on ${db.databaseName}.articles`);
            process.exit(0);
        })
        .catch((e) => { console.error(e.message); process.exit(1); });
}

module.exports = { ensureVectorIndex };
