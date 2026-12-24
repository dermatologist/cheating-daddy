const { describe, it } = require('node:test');
const assert = require('node:assert');

// Mock the external config validation function (copied from localai.js for testing)
function validateExternalConfig() {
    const extApiBase = process.env.EXT_API_BASE;
    const extApiModel = process.env.EXT_API_Model;
    const extApiKey = process.env.EXT_API_KEY;

    const errors = [];

    // Check required variables
    if (!extApiBase) {
        errors.push('EXT_API_BASE environment variable is not set');
    } else {
        // Validate URL
        try {
            const url = new URL(extApiBase);

            // Check protocol
            if (url.protocol !== 'https:' && url.protocol !== 'http:') {
                errors.push(`EXT_API_BASE must be HTTP or HTTPS (got: ${url.protocol})`);
            }

            // Check for credentials in URL
            if (url.username || url.password) {
                errors.push('EXT_API_BASE must not contain credentials in the URL');
            }

            // Check HTTP hosts (only allow localhost)
            if (url.protocol === 'http:') {
                const host = url.hostname.toLowerCase();
                if (!['localhost', '127.0.0.1', '::1'].includes(host)) {
                    errors.push('HTTP URLs are only allowed for localhost, 127.0.0.1, or ::1');
                }
            }
        } catch (e) {
            errors.push(`EXT_API_BASE is not a valid URL: ${extApiBase}`);
        }
    }

    if (!extApiModel) {
        errors.push('EXT_API_Model environment variable is not set');
    }

    // Return validation result
    if (errors.length > 0) {
        return { valid: false, errors };
    }

    return {
        valid: true,
        config: {
            endpoint: extApiBase,
            model: extApiModel,
            apiKey: extApiKey || undefined,
        },
    };
}

function cleanupEnv() {
    delete process.env.EXT_API_BASE;
    delete process.env.EXT_API_Model;
    delete process.env.EXT_API_KEY;
}

describe('External Config Validation', () => {
    it('should reject missing EXT_API_BASE', () => {
        cleanupEnv();
        process.env.EXT_API_Model = 'test-model';
        const result = validateExternalConfig();

        assert.equal(result.valid, false);
        assert.ok(result.errors.some(e => e.includes('EXT_API_BASE')));
    });

    it('should reject missing EXT_API_Model', () => {
        cleanupEnv();
        process.env.EXT_API_BASE = 'https://api.example.com/v1/chat/completions';
        const result = validateExternalConfig();

        assert.equal(result.valid, false);
        assert.ok(result.errors.some(e => e.includes('EXT_API_Model')));
    });

    it('should accept valid HTTPS endpoint', () => {
        cleanupEnv();
        process.env.EXT_API_BASE = 'https://api.example.com/v1/chat/completions';
        process.env.EXT_API_Model = 'test-model';
        const result = validateExternalConfig();

        assert.equal(result.valid, true);
        assert.equal(result.config.endpoint, process.env.EXT_API_BASE);
        assert.equal(result.config.model, process.env.EXT_API_Model);
        assert.equal(result.config.apiKey, undefined);
    });

    it('should accept valid localhost HTTP endpoint', () => {
        cleanupEnv();
        process.env.EXT_API_BASE = 'http://localhost:11434/v1/chat/completions';
        process.env.EXT_API_Model = 'llama3.2';
        const result = validateExternalConfig();

        assert.equal(result.valid, true);
    });

    it('should accept 127.0.0.1 HTTP endpoint', () => {
        cleanupEnv();
        process.env.EXT_API_BASE = 'http://127.0.0.1:1234/v1/chat/completions';
        process.env.EXT_API_Model = 'test-model';
        const result = validateExternalConfig();

        assert.equal(result.valid, true);
    });

    it('should reject non-localhost HTTP endpoint', () => {
        cleanupEnv();
        process.env.EXT_API_BASE = 'http://api.example.com/v1/chat/completions';
        process.env.EXT_API_Model = 'test-model';
        const result = validateExternalConfig();

        assert.equal(result.valid, false);
        assert.ok(result.errors.some(e => e.includes('localhost')));
    });

    it('should reject credentials in URL', () => {
        cleanupEnv();
        process.env.EXT_API_BASE = 'https://user:pass@api.example.com/v1/chat/completions';
        process.env.EXT_API_Model = 'test-model';
        const result = validateExternalConfig();

        assert.equal(result.valid, false);
        assert.ok(result.errors.some(e => e.includes('credentials')));
    });

    it('should reject invalid URL', () => {
        cleanupEnv();
        process.env.EXT_API_BASE = 'not-a-url';
        process.env.EXT_API_Model = 'test-model';
        const result = validateExternalConfig();

        assert.equal(result.valid, false);
        assert.ok(result.errors.some(e => e.includes('valid URL')));
    });

    it('should reject non-HTTP protocol', () => {
        cleanupEnv();
        process.env.EXT_API_BASE = 'ftp://api.example.com/v1/chat/completions';
        process.env.EXT_API_Model = 'test-model';
        const result = validateExternalConfig();

        assert.equal(result.valid, false);
        assert.ok(result.errors.some(e => e.includes('HTTP or HTTPS')));
    });

    it('should accept optional API key', () => {
        cleanupEnv();
        process.env.EXT_API_BASE = 'https://api.example.com/v1/chat/completions';
        process.env.EXT_API_Model = 'test-model';
        process.env.EXT_API_KEY = 'test-key-123';
        const result = validateExternalConfig();

        assert.equal(result.valid, true);
        assert.equal(result.config.apiKey, 'test-key-123');
    });

    it('should handle case-sensitive variable names', () => {
        cleanupEnv();
        // Wrong case - should be rejected
        process.env.EXT_api_base = 'https://api.example.com/v1/chat/completions';
        process.env.EXT_api_model = 'test-model';
        const result = validateExternalConfig();

        assert.equal(result.valid, false);
        assert.ok(result.errors.some(e => e.includes('EXT_API_BASE')));
        assert.ok(result.errors.some(e => e.includes('EXT_API_Model')));
    });
});
