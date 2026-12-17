'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ARTIFACTS, EXTENSION_ASSET, buildChannel, extensionIdFromManifestKey } = require('./build-local-agent-channel');

const root = path.join(__dirname, '..');
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
assert.equal(lock.version, version, 'lockfile release version must match package.json');
assert.equal(lock.packages[''].version, version, 'lockfile root version must match package.json');
const tag = `v${version}`;
if (process.env.GITHUB_REF_TYPE === 'tag') {
    assert.equal(process.env.GITHUB_REF_NAME, tag, 'actual release tag must match package.json before builds');
}
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rai-agent-release-test-'));
try {
    for (const fileName of Object.values(ARTIFACTS)) fs.writeFileSync(path.join(directory, fileName), fileName);
    fs.writeFileSync(path.join(directory, EXTENSION_ASSET), 'extension archive');
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'browser-extension', 'manifest.json'), 'utf8'));
    const channel = buildChannel({
        directory,
        version,
        tag,
        manifest
    });
    assert.equal(channel.schema, 'rai-local-agent-channel/v1');
    assert.equal(Object.keys(channel.artifacts).length, 4);
    for (const artifact of Object.values(channel.artifacts)) {
        assert.match(artifact.sha256, /^[a-f0-9]{64}$/);
        assert.ok(artifact.url.startsWith(`https://github.com/Rick-953/RAI/releases/download/${tag}/`));
    }
    assert.equal(channel.extensions.distribution, 'github-unpacked');
    assert.equal(channel.extensions.id, 'clnmniaaodjmcgnemigghniekmahgcgi');
    assert.equal(channel.extensions.chrome, channel.extensions.id);
    assert.equal(channel.extensions.edge, channel.extensions.id);
    assert.match(channel.extensions.artifact.sha256, /^[a-f0-9]{64}$/);
    assert.match(channel.extensions.artifact.url, /\/rai-connect-extension\.zip$/);
    assert.equal(extensionIdFromManifestKey(manifest.key), channel.extensions.id);
    assert.throws(() => buildChannel({ directory, version: '0.13.0', tag: 'x', manifest }), /version must match/);
    assert.throws(() => buildChannel({ directory, version, tag: 'v0.0.0', manifest }), /tag must match/);
    assert.throws(() => buildChannel({ directory, version, tag, manifest: { ...manifest, version: '0.0.0' } }), /version must match/);
    assert.throws(() => extensionIdFromManifestKey('not-base64'), /manifest key/);
    assert.equal(manifest.manifest_version, 3);
    assert.equal(manifest.version, version, 'extension release version must match package.json');
    assert.ok(manifest.key);
    assert.ok(manifest.permissions.includes('nativeMessaging'));
    assert.ok(manifest.host_permissions.includes('https://*/*'));
    const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
    for (const route of [
        '/api/agent/pairings/start',
        '/api/agent/pairings/:id/complete',
        '/api/agent/devices',
        '/api/agent/devices/:id',
        '/api/agent/sessions',
        '/api/agent/sessions/:id/accept',
        '/api/agent/sessions/:id',
        '/api/agent/tool-runs',
        '/api/agent/tool-results',
        '/api/agent/tool-result'
    ]) {
        const escaped = route.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        assert.match(server, new RegExp(`app\\.(?:get|post|delete)\\('${escaped}', apiLimiter, authenticateToken`));
    }
    assert.match(server, /rawClientFileExecution === true && !req\.softwareClient/);
    assert.match(server, /localAgentService\.resolveChatSession/);
    assert.match(server, /formatPrivateLogFingerprint\(requestedSessionId \|\| '', 'sessionId'\)/);
    const validation = server.indexOf('localAgentService.validateToolResult');
    const claim = server.indexOf('claimClientToolPending(claimedRequestId)', validation);
    const finalize = server.indexOf('localAgentService.finalizeToolResult', validation);
    assert.ok(validation > 0 && claim > validation && finalize > claim, 'signed result must validate, match pending, then finalize');
    assert.match(server, /name: 'process_exec'/);
    const background = fs.readFileSync(path.join(__dirname, '..', 'browser-extension', 'background.js'), 'utf8');
    assert.match(background, /controlledTabId/);
    assert.doesNotMatch(background, /executeBrowserAction\([^\n]+sender\.tab/);
    const nativeSource = fs.readFileSync(path.join(__dirname, '..', 'rai-agent', 'src', 'native.rs'), 'utf8');
    assert.match(nativeSource, /MAX_TRANSPORT_RESULT_BYTES/);
    assert.match(nativeSource, /RAI_LOCAL_OUTPUT_TRUNCATED_FOR_TRANSPORT/);
    const installSource = fs.readFileSync(path.join(__dirname, '..', 'rai-agent', 'src', 'install.rs'), 'utf8');
    assert.match(installSource, /MOVEFILE_REPLACE_EXISTING/);
    const localReleaseWorkflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'local-agent-release.yml'), 'utf8');
    const securityWorkflow = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'security.yml'), 'utf8');
    assert.match(localReleaseWorkflow, /- 'package\.json'/);
    assert.match(localReleaseWorkflow, /- 'package-lock\.json'/);
    assert.match(localReleaseWorkflow, /release-preflight:[\s\S]*node scripts\/local-agent-release-regression\.js/);
    for (const job of ['build-agent', 'agent-sbom']) {
        assert.match(localReleaseWorkflow, new RegExp(`  ${job}:\\r?\\n    needs: \\[release-preflight\\]`));
    }
    const installPosition = securityWorkflow.indexOf('      - name: Install Tauri check prerequisites');
    const preflightPosition = securityWorkflow.indexOf('      - name: Verify release version and channel contract');
    assert.ok(preflightPosition > 0 && preflightPosition < installPosition, 'release consistency must fail before dependency/build work');
    assert.match(securityWorkflow.slice(preflightPosition, installPosition), /node scripts\/local-agent-release-regression\.js/);
    assert.match(localReleaseWorkflow, /dist\/LOCAL_AGENT_SHA256SUMS/);
    assert.doesNotMatch(localReleaseWorkflow, /dist\/SHA256SUMS/);
    assert.match(securityWorkflow, /for attempt in \$\(seq 1 15\)/);
    assert.match(securityWorkflow, /new draft release could not be resolved by tag/);
    const unixInstaller = fs.readFileSync(path.join(__dirname, '..', 'install.sh'), 'utf8');
    const windowsInstaller = fs.readFileSync(path.join(__dirname, '..', 'install.ps1'), 'utf8');
    for (const installer of [unixInstaller, windowsInstaller]) {
        assert.match(installer, /github-unpacked/);
        assert.match(installer, /rai-connect-extension\.zip/);
        assert.doesNotMatch(installer, /open-store=false/);
        assert.match(installer, /extensionTarget|EXTENSION_TARGET/);
    }
    const localAgentCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'local-agent.css'), 'utf8');
    assert.match(localAgentCss, /margin:\s*0 auto var\(--chat-content-bottom-clearance/);
    assert.match(localAgentCss, /grid-auto-rows:\s*minmax\(56px, max-content\)/);
    assert.match(localAgentCss, /\.local-agent-activity\[hidden\]\s*\{\s*display:\s*none/);
    assert.match(localAgentCss, /\.settings-connect-command-list\s*\{[\s\S]*grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/);
    assert.match(localAgentCss, /@media \(max-width:\s*600px\)[\s\S]*\.settings-connect-command-list\s*\{\s*grid-template-columns:\s*1fr/);
    assert.match(localAgentCss, /@media \(max-width:\s*600px\)[\s\S]*\.settings-connect-install-header\s*\{[^}]*flex-direction:\s*column/);
    const web = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    const capabilitiesStart = web.indexOf('data-settings-panel="capabilities"');
    const securityStart = web.indexOf('data-settings-panel="security"');
    const localAgentCard = web.indexOf('id="settingsLocalAgentCard"');
    assert.ok(capabilitiesStart > 0 && localAgentCard > capabilitiesStart && localAgentCard < securityStart, 'Local Agent settings must be under Capabilities');
    assert.equal((web.match(/id="settingsLocalAgentCard"/g) || []).length, 1);
    assert.match(web, /id="settingsRaiConnectInstall"/);
    assert.doesNotMatch(web, /releases\/latest\/download\/install\.(sh|ps1)|chrome:\/\/extensions|edge:\/\/extensions/);
    const webAgent = fs.readFileSync(path.join(__dirname, '..', 'public', 'cx-remote.js'), 'utf8');
    assert.match(webAgent, /cx-online-v1/);
    assert.match(webAgent, /switchSettingsSection\?\.\('capabilities'\)/);
    assert.match(webAgent, /confirmationCode/);
    const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
    const serviceWorker = fs.readFileSync(path.join(root, 'public', 'sw.js'), 'utf8');
    assert.ok(app.includes(`const RAI_APP_VERSION = '${version}';`), 'served app version must match the release');
    assert.ok(web.includes(`by Rick \u00b7 v${version}</div>`), 'entry version must match the release');
    assert.ok(serviceWorker.includes(`const RAI_SW_VERSION = '${version}-`), 'service worker must match the release');
    assert.match(app, /SETTINGS_SEARCH_TARGET_SELECTOR[\s\S]*'\.settings-connect-install'/);
    assert.match(app, /SETTINGS_SEARCH_TARGET_SELECTOR[\s\S]*'\.local-agent-settings-card'/);
    const build = app.match(/const RAI_BUILD_ID = '([^']+)'/)?.[1];
    assert.ok(build && serviceWorker.includes('cx-remote.js?v=' + build));
    assert.match(app, /remote: \['local-agent\.css', 'cx-remote\.js'\]/);
    assert.match(app, /openFeature\('remote'\)/);
    const { styles: settingsCss } = require('./frontend-sources');
    assert.match(settingsCss, /@media \(min-width:\s*861px\)\s*\{\s*\.settings-sidebar\s*\{[^}]*grid-template-rows:\s*auto auto minmax\(0, 1fr\)[^}]*overflow:\s*hidden/);
    assert.match(settingsCss, /@media \(min-width:\s*861px\)[\s\S]*?\.settings-nav\s*\{[^}]*overflow-y:\s*auto/);
    const desktopNav = web.match(/<nav class="settings-nav"[^>]*>([\s\S]*?)<\/nav>/)?.[1];
    assert.match(desktopNav, /data-settings-section="about"[\s\S]*class="settings-desktop-logout-link"/);
    console.log('local-agent release regression: ok');
} finally {
    fs.rmSync(directory, { recursive: true, force: true });
}
