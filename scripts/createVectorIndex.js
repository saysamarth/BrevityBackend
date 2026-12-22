#!/usr/bin/env node
/**
 * Create (or update) the Atlas Vector Search indexes: articles.embedding and
 * factchecks.embedding.
 * Safe to re-run. Usage: node scripts/createVectorIndex.js [--db <name>]
 *
 * Uses the raw createSearchIndexes/updateSearchIndex commands because the
 * bundled driver (5.x) cannot set type: "vectorSearch".
 */
require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');
const {
    VECTOR_INDEX_NAME, vectorIndexDefinition, FACTCHECK_INDEX_NAME, factCheckIndexDefinition,
} = require('../src/modules/ingest/vectorIndex');

const INDEXES = [
    { collection: 'articles', name: VECTOR_INDEX_NAME, definition: vectorIndexDefinition },
    { collection: 'factchecks', name: FACTCHECK_INDEX_NAME, definition: factCheckIndexDefinition },
];

async function ensureVectorIndex(db, collection = 'articles', name = VECTOR_INDEX_NAME, definition = vectorIndexDefinition()) {
    const existing = await db.collection(collection).listSearchIndexes(name).toArray().catch(() => []);
    if (existing.length) {
        await db.command({ updateSearchIndex: collection, name, definition });
        return 'updated';
    }
    await db.command({
        createSearchIndexes: collection,
        indexes: [{ name, type: 'vectorSearch', definition }],
    });
    return 'created';
}

if (require.main === module) {
    const dbFlag = process.argv.indexOf('--db');
    const dbName = dbFlag > -1 ? process.argv[dbFlag + 1] : undefined;
    mongoose.connect(process.env.MONGODB_URI, { dbName, serverSelectionTimeoutMS: 10000 })
        .then(async () => {
            const db = mongoose.connection.db;
            for (const ix of INDEXES) {
                if (!(await db.listCollections({ name: ix.collection }).hasNext())) await db.createCollection(ix.collection);
                const result = await ensureVectorIndex(db, ix.collection, ix.name, ix.definition());
                console.log(`${ix.name}: ${result} on ${db.databaseName}.${ix.collection}`);
            }
            process.exit(0);
        })
        .catch((e) => { console.error(e.message); process.exit(1); });
}

module.exports = { ensureVectorIndex };
