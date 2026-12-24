/**
 * Academic Search API Integration
 * Provides unified access to Crossref, OpenAlex, Semantic Scholar, and PubMed
 * with caching, rate limiting, and load balancing.
 */

// In-memory cache: Map<query, { results, timestamp, source }>
const queryCache = new Map();

// Rate limiting: Map<apiName, { timestamps: number[], limit: number, windowMs: number }>
const rateLimiters = new Map();

// Circuit breaker: Map<apiName, { failures: number, lastFailure: number, disabledUntil: number }>
const circuitBreakers = new Map();

// Request queue for debouncing
let requestQueue = [];
let requestTimeout = null;

// Configuration
const DEFAULT_CONFIG = {
    cacheTTL: 300000, // 5 minutes in milliseconds
    rateLimitWindow: 60000, // 60 seconds
    rateLimitMax: 10, // max requests per window per API
    debounceDelay: 200, // 200ms between requests
    maxRetries: 3,
    circuitBreakerThreshold: 3, // disable after 3 consecutive failures
    circuitBreakerReset: 60000, // reset after 60 seconds
    retryDelays: [1000, 2000, 4000], // exponential backoff
};

let config = { ...DEFAULT_CONFIG };

// Initialize rate limiters for each API
function initializeRateLimiters() {
    const apis = ['crossref', 'openalex', 'semanticScholar', 'pubmed'];
    apis.forEach(api => {
        rateLimiters.set(api, {
            timestamps: [],
            limit: DEFAULT_CONFIG.rateLimitMax,
            windowMs: DEFAULT_CONFIG.rateLimitWindow
        });

        circuitBreakers.set(api, {
            failures: 0,
            lastFailure: 0,
            disabledUntil: 0
        });
    });
}

initializeRateLimiters();

/**
 * Update configuration
 */
function updateConfig(newConfig) {
    config = { ...config, ...newConfig };
    console.log('[AcademicSearch] Config updated:', config);
}

/**
 * Get current configuration
 */
function getConfig() {
    return { ...config };
}

/**
 * Check if API is rate limited
 */
function isRateLimited(apiName) {
    const limiter = rateLimiters.get(apiName);
    if (!limiter) return false;

    const now = Date.now();
    // Remove timestamps outside the window
    limiter.timestamps = limiter.timestamps.filter(t => now - t < limiter.windowMs);

    return limiter.timestamps.length >= limiter.limit;
}

/**
 * Record a request for rate limiting
 */
function recordRequest(apiName) {
    const limiter = rateLimiters.get(apiName);
    if (limiter) {
        limiter.timestamps.push(Date.now());
    }
}

/**
 * Check if circuit breaker is open (API disabled)
 */
function isCircuitOpen(apiName) {
    const breaker = circuitBreakers.get(apiName);
    if (!breaker) return false;

    const now = Date.now();
    // Reset if enough time has passed
    if (breaker.disabledUntil > 0 && now >= breaker.disabledUntil) {
        breaker.failures = 0;
        breaker.disabledUntil = 0;
        console.log(`[AcademicSearch] Circuit breaker reset for ${apiName}`);
        return false;
    }

    return breaker.disabledUntil > 0;
}

/**
 * Record API failure for circuit breaker
 */
function recordFailure(apiName) {
    const breaker = circuitBreakers.get(apiName);
    if (breaker) {
        breaker.failures++;
        breaker.lastFailure = Date.now();

        if (breaker.failures >= config.circuitBreakerThreshold) {
            breaker.disabledUntil = Date.now() + config.circuitBreakerReset;
            console.log(`[AcademicSearch] Circuit breaker OPEN for ${apiName} (failures: ${breaker.failures})`);
        }
    }
}

/**
 * Record API success for circuit breaker
 */
function recordSuccess(apiName) {
    const breaker = circuitBreakers.get(apiName);
    if (breaker) {
        breaker.failures = 0;
        breaker.disabledUntil = 0;
    }
}

/**
 * Cache operations
 */
function getCachedQuery(query) {
    const cached = queryCache.get(query.toLowerCase());
    if (!cached) return null;

    const now = Date.now();
    if (now - cached.timestamp > config.cacheTTL) {
        // Cache expired
        queryCache.delete(query.toLowerCase());
        console.log(`[AcademicSearch] Cache expired for query: ${query}`);
        return null;
    }

    console.log(`[AcademicSearch] Cache HIT for query: ${query} (source: ${cached.source})`);
    return cached.results;
}

function cacheQuery(query, results, source) {
    queryCache.set(query.toLowerCase(), {
        results,
        timestamp: Date.now(),
        source
    });
    console.log(`[AcademicSearch] Cache SET for query: ${query} (source: ${source}, size: ${queryCache.size})`);
}

function getCacheStats() {
    return {
        size: queryCache.size,
        ttl: config.cacheTTL,
        keys: Array.from(queryCache.keys())
    };
}

function clearCache() {
    queryCache.clear();
    console.log('[AcademicSearch] Cache cleared');
}

/**
 * Crossref API - General academic papers and citations
 * https://www.crossref.org/documentation/metadata-search/metadata-search-api/
 */
async function searchCrossref(query, options = {}) {
    const apiName = 'crossref';

    // Check circuit breaker
    if (isCircuitOpen(apiName)) {
        console.log(`[AcademicSearch] ${apiName} circuit breaker is OPEN, skipping`);
        return null;
    }

    // Check rate limit
    if (isRateLimited(apiName)) {
        console.log(`[AcademicSearch] ${apiName} rate limited, skipping`);
        return null;
    }

    const rows = options.limit || 5;
    const url = `https://api.crossref.org/works?query=${encodeURIComponent(query)}&rows=${rows}&select=title,published,author,DOI,abstract`;

    try {
        recordRequest(apiName);
        console.log(`[AcademicSearch] Searching Crossref: ${query}`);

        const response = await fetch(url, {
            headers: {
                'Accept': 'application/json',
                'User-Agent': 'cheating-daddy/0.9.0'
            }
        });

        if (!response.ok) {
            throw new Error(`Crossref API error: ${response.status}`);
        }

        const data = await response.json();
        recordSuccess(apiName);

        const results = (data.message?.items || []).map(item => ({
            title: item.title?.[0] || 'No title',
            authors: item.author?.map(a => `${a.given} ${a.family}`).join(', ') || 'Unknown authors',
            published: item.published?.['date-parts']?.[0] ?
                `${item.published['date-parts'][0][0]}-${item.published['date-parts'][0][1]}` : 'No date',
            doi: item.DOI || 'No DOI',
            abstract: item.abstract || 'No abstract',
            url: `https://doi.org/${item.DOI}`,
            source: 'Crossref'
        }));

        cacheQuery(query, results, apiName);
        console.log(`[AcademicSearch] Crossref found ${results.length} results`);

        return { source: apiName, results, count: results.length };

    } catch (error) {
        console.error(`[AcademicSearch] Crossref error:`, error.message);
        recordFailure(apiName);
        return null;
    }
}

/**
 * OpenAlex API - Open research data and publications
 * https://openalex.org/help/api
 */
async function searchOpenAlex(query, options = {}) {
    const apiName = 'openalex';

    if (isCircuitOpen(apiName)) {
        console.log(`[AcademicSearch] ${apiName} circuit breaker is OPEN, skipping`);
        return null;
    }

    if (isRateLimited(apiName)) {
        console.log(`[AcademicSearch] ${apiName} rate limited, skipping`);
        return null;
    }

    const perPage = options.limit || 5;
    const url = `https://api.openalex.org/works?search=${encodeURIComponent(query)}&per_page=${perPage}&output=compact`;

    try {
        recordRequest(apiName);
        console.log(`[AcademicSearch] Searching OpenAlex: ${query}`);

        const response = await fetch(url, {
            headers: {
                'Accept': 'application/json',
                'User-Agent': 'cheating-daddy/0.9.0'
            }
        });

        if (!response.ok) {
            throw new Error(`OpenAlex API error: ${response.status}`);
        }

        const data = await response.json();
        recordSuccess(apiName);

        const results = (data.results || []).map(item => ({
            title: item.display_title || 'No title',
            authors: item.author_edges?.slice(0, 5).map(e => e.author?.display_name).join(', ') || 'Unknown authors',
            published: item.publication_year ? `${item.publication_year}` : 'No date',
            doi: item.doi || 'No DOI',
            abstract: item.abstract || 'No abstract',
            url: item.id || '',
            source: 'OpenAlex'
        }));

        cacheQuery(query, results, apiName);
        console.log(`[AcademicSearch] OpenAlex found ${results.length} results`);

        return { source: apiName, results, count: results.length };

    } catch (error) {
        console.error(`[AcademicSearch] OpenAlex error:`, error.message);
        recordFailure(apiName);
        return null;
    }
}

/**
 * Semantic Scholar API - Computer science and technical papers
 * https://www.semanticscholar.org/product/api
 */
async function searchSemanticScholar(query, options = {}) {
    const apiName = 'semanticScholar';

    if (isCircuitOpen(apiName)) {
        console.log(`[AcademicSearch] ${apiName} circuit breaker is OPEN, skipping`);
        return null;
    }

    if (isRateLimited(apiName)) {
        console.log(`[AcademicSearch] ${apiName} rate limited, skipping`);
        return null;
    }

    const limit = options.limit || 5;
    const url = `https://api.semanticscholar.org/graph/v1/paper/search?query=${encodeURIComponent(query)}&limit=${limit}`;

    try {
        recordRequest(apiName);
        console.log(`[AcademicSearch] Searching Semantic Scholar: ${query}`);

        const response = await fetch(url, {
            headers: {
                'Accept': 'application/json',
                'User-Agent': 'cheating-daddy/0.9.0'
            }
        });

        if (!response.ok) {
            throw new Error(`Semantic Scholar API error: ${response.status}`);
        }

        const data = await response.json();
        recordSuccess(apiName);

        const results = (data.data || []).map(item => ({
            title: item.title || 'No title',
            authors: item.authors?.map(a => a.name).join(', ') || 'Unknown authors',
            published: item.year ? `${item.year}` : 'No date',
            doi: item.doi || 'No DOI',
            abstract: item.abstract || 'No abstract',
            url: item.openAccessPdf?.url || item.url || '',
            source: 'Semantic Scholar'
        }));

        cacheQuery(query, results, apiName);
        console.log(`[AcademicSearch] Semantic Scholar found ${results.length} results`);

        return { source: apiName, results, count: results.length };

    } catch (error) {
        console.error(`[AcademicSearch] Semantic Scholar error:`, error.message);
        recordFailure(apiName);
        return null;
    }
}

/**
 * PubMed API - Biomedical and life sciences research
 * https://www.ncbi.nlm.nih.gov/books/NBK25501/
 */
async function searchPubMed(query, options = {}) {
    const apiName = 'pubmed';

    if (isCircuitOpen(apiName)) {
        console.log(`[AcademicSearch] ${apiName} circuit breaker is OPEN, skipping`);
        return null;
    }

    if (isRateLimited(apiName)) {
        console.log(`[AcademicSearch] ${apiName} rate limited, skipping`);
        return null;
    }

    const retmax = options.limit || 5;
    const url = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&term=${encodeURIComponent(query)}&retmax=${retmax}&retmode=json`;

    try {
        recordRequest(apiName);
        console.log(`[AcademicSearch] Searching PubMed: ${query}`);

        const response = await fetch(url, {
            headers: {
                'Accept': 'application/json',
                'User-Agent': 'cheating-daddy/0.9.0'
            }
        });

        if (!response.ok) {
            throw new Error(`PubMed API error: ${response.status}`);
        }

        const data = await response.json();
        recordSuccess(apiName);

        const results = Object.values(data.result || {}).map(item => ({
            title: item.title || 'No title',
            authors: item.authors?.slice(0, 5).map(a => a.name).join(', ') || 'Unknown authors',
            published: item.pubdate || 'No date',
            doi: item.elocationid || 'No DOI',
            abstract: item.summary || 'No abstract',
            url: `https://pubmed.ncbi.nlm.nih.gov/${item.uid}`,
            source: 'PubMed'
        }));

        cacheQuery(query, results, apiName);
        console.log(`[AcademicSearch] PubMed found ${results.length} results`);

        return { source: apiName, results, count: results.length };

    } catch (error) {
        console.error(`[AcademicSearch] PubMed error:`, error.message);
        recordFailure(apiName);
        return null;
    }
}

/**
 * Search all databases with load balancing and retry logic
 */
async function searchAllDatabases(query, options = {}) {
    console.log(`[AcademicSearch] Starting unified search for: ${query}`);

    // Check cache first
    const cached = getCachedQuery(query);
    if (cached) {
        return {
            source: 'cache',
            results: cached,
            count: cached.length,
            cached: true
        };
    }

    const apis = [
        searchCrossref,
        searchOpenAlex,
        searchSemanticScholar,
        searchPubMed
    ];

    const allResults = [];
    const failedApis = [];

    // Round-robin load balancing: try APIs in order
    for (const api of apis) {
        try {
            const result = await api(query, options);
            if (result && result.results && result.results.length > 0) {
                allResults.push(...result.results);
            } else if (result === null) {
                failedApis.push(api.name);
            }
        } catch (error) {
            console.error(`[AcademicSearch] API call failed:`, error.message);
            failedApis.push(api.name);
        }

        // Small delay between requests to avoid overwhelming APIs
        await new Promise(resolve => setTimeout(resolve, config.debounceDelay));
    }

    if (allResults.length === 0) {
        console.log('[AcademicSearch] No results found from any API');
        return { source: 'all', results: [], count: 0 };
    }

    console.log(`[AcademicSearch] Unified search complete: ${allResults.length} total results`);

    // Cache the combined results
    cacheQuery(query, allResults, 'all');

    return {
        source: 'all',
        results: allResults,
        count: allResults.length,
        failedApis
    };
}

/**
 * Format search results for display in AI responses
 */
function formatResultsForAI(results, maxResults = 3) {
    if (!results || results.length === 0) {
        return "No relevant academic papers found.";
    }

    const formatted = results.slice(0, maxResults).map((paper, i) => {
        return `${i + 1}. **${paper.title}**
   - *Authors:* ${paper.authors}
   - *Published:* ${paper.published}
   - *Source:* ${paper.source}
   - *Abstract:* ${paper.abstract.length > 200 ? paper.abstract.substring(0, 200) + '...' : paper.abstract}
   - *Link:* ${paper.url}`;
    }).join('\n\n');

    return formatted;
}

// Export all functions
module.exports = {
    // API clients
    searchCrossref,
    searchOpenAlex,
    searchSemanticScholar,
    searchPubMed,

    // Unified search
    searchAllDatabases,

    // Cache operations
    getCachedQuery,
    cacheQuery,
    getCacheStats,
    clearCache,

    // Configuration
    updateConfig,
    getConfig,

    // Utilities
    formatResultsForAI,

    // Rate limiting and circuit breaker (for debugging)
    isRateLimited,
    isCircuitOpen,
};
