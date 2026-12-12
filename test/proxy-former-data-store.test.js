const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const testName = 'proxy-former-data-store';
const outputDir = process.env.ALEXA_COOKIE_TEST_OUTPUT_DIR || path.join(__dirname, '..', 'test-output');
const outputFile = path.join(outputDir, `${testName}.txt`);
const lines = [];

function line(value = '') {
    lines.push(value);
}

function writeOutput() {
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(outputFile, `${lines.join('\n')}\n`);
}

function recordAssertion(description, fn) {
    try {
        fn();
        line(`${description}: PASS`);
    } catch (err) {
        line(`${description}: FAIL`);
        writeOutput();
        throw err;
    }
}

const proxyFile = path.join(__dirname, '..', 'lib', 'proxy.js');
const source = fs.readFileSync(proxyFile, 'utf8');

let capturedProxyOptions;

function createExpressStub() {
    return {
        use() {},
        get() {},
        listen() {
            const server = {
                address: () => ({ port: 3456 }),
                on: () => server
            };
            return server;
        }
    };
}

function loadProxyModule() {
    const module = { exports: {} };
    const sandbox = {
        Buffer,
        URL,
        __dirname: path.dirname(proxyFile),
        console,
        module,
        exports: module.exports,
        require(name) {
            if (name === 'express') return createExpressStub;
            if (name === 'http-proxy-response-rewrite') return () => {};
            if (name === 'http-proxy-middleware') {
                return {
                    createProxyMiddleware(_context, options) {
                        capturedProxyOptions = options;
                        return function proxyMiddleware() {};
                    }
                };
            }
            if (name === 'cookie') {
                return { parse: () => ({}) };
            }
            return require(name);
        }
    };
    vm.runInNewContext(source, sandbox, { filename: proxyFile });
    return module.exports;
}

function startProxy(options) {
    loadProxyModule().initAmazonProxy(options);
    const req = { method: 'GET', url: '/', headers: { host: '127.0.0.1:3456' } };
    const target = capturedProxyOptions.router(req);
    return new URL(capturedProxyOptions.pathRewrite(req.url, req), target).searchParams.get('openid.oa2.client_id');
}

function createOptions(formerDataStorePath) {
    return {
        proxyOwnIp: '127.0.0.1',
        proxyPort: 3456,
        proxyListenBind: '0.0.0.0',
        baseAmazonPage: 'amazon.de',
        baseAmazonPageHandle: '_de',
        formerDataStorePath
    };
}

const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alexa-cookie-proxy-former-data-'));
const storePath = path.join(storeDir, 'store.json');
const readStore = () => JSON.parse(fs.readFileSync(storePath, 'utf8'));

try {
    line('TEST: former data store at a custom path');

    const firstClientId = startProxy(createOptions(storePath));
    const firstStore = readStore();

    const options = createOptions(storePath);
    const secondClientId = startProxy(options);

    recordAssertion('second proxy start reuses the stored device id', () => {
        assert.strictEqual(secondClientId, firstClientId);
    });
    recordAssertion('second proxy start keeps frc, map-md and deviceId in the store', () => {
        assert.deepStrictEqual(readStore(), firstStore);
    });
    recordAssertion('stored data is not written into the options of the caller', () => {
        assert.ok(!('formerRegistrationData' in options));
    });
    recordAssertion('another proxy start with the same options reuses the stored device id', () => {
        assert.strictEqual(startProxy(options), firstClientId);
    });
    recordAssertion('store with another version is ignored', () => {
        fs.writeFileSync(storePath, JSON.stringify({ ...firstStore, storeVersion: firstStore.storeVersion - 1 }));
        assert.notStrictEqual(startProxy(createOptions(storePath)), firstClientId);
        assert.notStrictEqual(readStore().frc, firstStore.frc);
    });

    recordAssertion('unreadable store is ignored', () => {
        fs.writeFileSync(storePath, '{"storeVersion":');
        assert.notStrictEqual(startProxy(createOptions(storePath)), firstClientId);
        assert.strictEqual(readStore().storeVersion, firstStore.storeVersion);
    });
    recordAssertion('formerRegistrationData of the caller has priority over the store', () => {
        fs.writeFileSync(storePath, JSON.stringify(firstStore));
        const formerRegistrationData = { frc: 'CALLER_FRC', 'map-md': 'CALLER_MAP_MD', deviceId: 'CALLER_DEVICE_ID' };
        const clientId = startProxy({ ...createOptions(storePath), formerRegistrationData });
        const store = readStore();
        assert.strictEqual(store.frc, 'CALLER_FRC');
        assert.strictEqual(store['map-md'], 'CALLER_MAP_MD');
        assert.notStrictEqual(clientId, firstClientId);
        assert.notStrictEqual(clientId, 'device:CALLER_DEVICE_ID');
    });

    line('RESULT: PASS');
    writeOutput();
} catch (err) {
    line('RESULT: FAIL');
    writeOutput();
    throw err;
} finally {
    fs.rmSync(storeDir, { recursive: true, force: true });
}
