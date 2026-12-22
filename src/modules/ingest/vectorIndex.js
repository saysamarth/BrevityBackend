/**
 * Atlas Vector Search index on articles.embedding.
 * Filter fields let $vectorSearch pre-filter by language, recency, category,
 * source and story without a post-filter scan.
 */
const VECTOR_INDEX_NAME = 'articles_embedding';

function vectorIndexDefinition(numDimensions = Number(process.env.EMBEDDING_DIMS) || 768) {
    return {
        fields: [
            { type: 'vector', path: 'embedding', numDimensions, similarity: 'cosine' },
            { type: 'filter', path: 'lang' },
            { type: 'filter', path: 'publishedAt' },
            { type: 'filter', path: 'category' },
            { type: 'filter', path: 'sourceId' },
            { type: 'filter', path: 'storyId' },
        ],
    };
}

/** Vector index on factchecks.embedding (claim vectors), for matching story claims. */
const FACTCHECK_INDEX_NAME = 'factchecks_embedding';

function factCheckIndexDefinition(numDimensions = Number(process.env.EMBEDDING_DIMS) || 768) {
    return {
        fields: [
            { type: 'vector', path: 'embedding', numDimensions, similarity: 'cosine' },
            { type: 'filter', path: 'verdict' },
            { type: 'filter', path: 'publishedAt' },
            { type: 'filter', path: 'lang' },
        ],
    };
}

module.exports = { VECTOR_INDEX_NAME, vectorIndexDefinition, FACTCHECK_INDEX_NAME, factCheckIndexDefinition };
