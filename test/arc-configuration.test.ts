// Copyright 2026 Karim Akacem
// SPDX-License-Identifier: Apache-2.0
//
// Runs inside an aws-blockchain-node-runners checkout with this blueprint
// installed (see .github/workflows/ci.yml): copy this file to test/integration/.

import * as fs from 'fs';
import * as path from 'path';
import { ConfigurationLoader } from '../../lib/core/configuration-loader';
import { DeploymentMode } from '../../lib/interfaces/enums';

const BLUEPRINT = path.join(process.cwd(), 'node_modules', 'aws-bnr-blueprint-arc');
const CONFIG = 'arc-execution-0.9.0-arc-consensus-0.9.0-full.yml';
const SAMPLES: Array<{ file: string; network: string; mode: DeploymentMode }> = [
    { file: '.env-testnet-arc-execution-arc-consensus-full', network: 'testnet', mode: DeploymentMode.SINGLE_NODE },
    { file: '.env-mainnet-arc-execution-arc-consensus-full', network: 'mainnet', mode: DeploymentMode.SINGLE_NODE },
    { file: '.env-mainnet-arc-execution-arc-consensus-full-ha', network: 'mainnet', mode: DeploymentMode.HA_NODES },
];

describe('Arc Protocol Configuration', () => {
    let configLoader: ConfigurationLoader;

    beforeEach(() => {
        configLoader = new ConfigurationLoader('blueprints');
    });

    describe('Protocol Configuration', () => {
        it('should load the Arc protocol configuration', () => {
            const protocolConfig = configLoader.loadProtocolConfig('arc');

            expect(protocolConfig.BLOCKCHAIN_PROTOCOL).toBe('arc');
            expect(protocolConfig.supportedDeploymentModes).toContain(DeploymentMode.SINGLE_NODE);
            expect(protocolConfig.supportedDeploymentModes).toContain(DeploymentMode.HA_NODES);
            expect(protocolConfig.BC_NETWORKS).toEqual(['mainnet', 'testnet']);
        });

        it('should default to the pinned client configuration', () => {
            const protocolConfig = configLoader.loadProtocolConfig('arc');

            expect(protocolConfig.defaultConfiguration).toBe(CONFIG);
            expect(protocolConfig.availableConfigurations.map(c => c.name)).toContain(CONFIG);
        });

        it('should expose only VPC-internal RPC and WebSocket ports', () => {
            const protocolConfig = configLoader.loadProtocolConfig('arc');

            expect(protocolConfig.requiredPorts.map(p => p.port).sort()).toEqual([8545, 8546]);
            protocolConfig.requiredPorts.forEach(p => {
                expect(p.protocol).toBe('tcp');
                expect(p.public).toBe(false);
            });
        });

        it('should use the ARC custom variable prefix', () => {
            const protocolConfig = configLoader.loadProtocolConfig('arc');

            expect(protocolConfig.customEnvVarsNamePrefix).toBe('ARC');
        });

        it('should monitor both clients', () => {
            const protocolConfig = configLoader.loadProtocolConfig('arc');

            expect(protocolConfig.monitoring.clientNames).toEqual(['arc-execution', 'arc-consensus']);
        });
    });

    describe.each(SAMPLES)('Sample $file', ({ file, network, mode }) => {
        const envPath = path.join(BLUEPRINT, 'samples', file);

        it('should load with the expected network, mode and client configuration', () => {
            const envConfig = configLoader.loadEnvironmentConfig(envPath);

            expect(envConfig.BLOCKCHAIN_PROTOCOL).toBe('arc');
            expect(envConfig.BC_NETWORK).toBe(network);
            expect(envConfig.DEPLOYMENT_MODE).toBe(mode);
            expect(envConfig.CLIENT_CONFIG).toBe(CONFIG);
        });

        it('should pass configuration validation apart from the account ID placeholder', () => {
            // Samples ship the repo-wide AWS_ACCOUNT_ID placeholder; users set
            // their own. Every other validation rule must pass. (The stand-in ID
            // is built at runtime so git-secrets does not flag a literal.)
            const envConfig = configLoader.loadEnvironmentConfig(envPath);
            const result = configLoader.validateConfiguration({ ...envConfig, AWS_ACCOUNT_ID: '1'.repeat(12) });

            expect(result.errors).toEqual([]);
            expect(result.isValid).toBe(true);
        });

        it('should use a supported network and an available client configuration', () => {
            const protocolConfig = configLoader.loadProtocolConfig('arc');
            const envConfig = configLoader.loadEnvironmentConfig(envPath);

            expect(protocolConfig.BC_NETWORKS).toContain(envConfig.BC_NETWORK);
            expect(protocolConfig.availableConfigurations.some(c => c.name === envConfig.CLIENT_CONFIG)).toBe(true);
        });

        it('should provision at least the 1000 GiB Arc requires', () => {
            const envConfig = configLoader.loadEnvironmentConfig(envPath);
            const dataVol = envConfig.DATA_VOLUMES.find(v => v.MOUNT_PATH === '/data');

            expect(dataVol).toBeDefined();
            expect(dataVol!.SIZE).toBeGreaterThanOrEqual(1000);
        });

        it('should leave the framework S3 snapshot restore disabled', () => {
            const envConfig = configLoader.loadEnvironmentConfig(envPath);

            expect(envConfig.SNAPSHOT_ENABLED).toBe(false);
        });
    });

    describe('HA sample', () => {
        it('should health-check the RPC port and accept the EL reply to a plain GET', () => {
            const envPath = path.join(BLUEPRINT, 'samples', '.env-mainnet-arc-execution-arc-consensus-full-ha');
            const envConfig = configLoader.loadEnvironmentConfig(envPath);

            expect(configLoader.validateHAConfigVariables(envConfig).isValid).toBe(true);
            expect(envConfig.HA_CONFIG!.HA_ALB_HEALTHCHECK_PORT).toBe(8545);
            expect(envConfig.HA_CONFIG!.HA_ALB_HEALTHCHECK_HTTP_CODES).toContain('405');
        });
    });

    describe('Arc v0.9.0 command lines', () => {
        const compose = () => fs.readFileSync(path.join(BLUEPRINT, 'configurations', CONFIG), 'utf8');

        it('should not pass flags v0.9.0 removed', () => {
            // A node started with any of these fails to parse its command line.
            ['--execution-persistence-backpressure', '--rpc.forwarder', '--eth-rpc-endpoint', '--execution-endpoint', '--execution-jwt'].forEach(flag => {
                expect(compose()).not.toMatch(new RegExp(`^\\s*- ${flag.replace(/\./g, '\\.')}\\b`, 'm'));
            });
        });

        it('should relay transactions with failover and serve Arc RPC from the local CL', () => {
            expect(compose()).toContain('- --arc.tx.relays=${ARC_TX_RELAYS}');
            expect(compose()).toContain('- --arc-rpc-upstream-url=http://127.0.0.1:31000');
        });

        it('should connect the CL to the EL over IPC only', () => {
            expect(compose()).toContain('- --eth-socket=/run/arc/reth.ipc');
            expect(compose()).toContain('- --execution-socket=/run/arc/auth.ipc');
        });

        it('should refuse the removed ARC_RPC_FORWARDER setting', () => {
            const nodeSh = fs.readFileSync(path.join(BLUEPRINT, 'user-data', 'node.sh'), 'utf8');

            expect(nodeSh).toMatch(/if \[ -n "\$\{ARC_RPC_FORWARDER:-\}" \]; then[\s\S]*?exit 1/);
        });
    });

    describe('Hardening', () => {
        const nodeSh = fs.readFileSync(path.join(BLUEPRINT, 'user-data', 'node.sh'), 'utf8');

        it('should give the EL time to write its blocks and keep needrestart away from it', () => {
            const compose = fs.readFileSync(path.join(BLUEPRINT, 'configurations', CONFIG), 'utf8');

            // Arc v0.9.0 needs at least 25 s; the service stop must outlast the grace period.
            expect(compose).toMatch(/stop_grace_period: 5m/);
            expect(Number(nodeSh.match(/^TimeoutStopSec=(\d+)$/m)![1])).toBeGreaterThan(300);
            expect(nodeSh).toContain('$nrconf{override_rc}{qr(^node\\.service$)} = 0;');
        });

        it('should keep fixed ports instead of overrides the security group ignores', () => {
            const files = ['user-data/node.sh', 'README.md', `configurations/${CONFIG}`, ...fs.readdirSync(path.join(BLUEPRINT, 'samples')).map(f => `samples/${f}`)];
            files.forEach(f => {
                expect(fs.readFileSync(path.join(BLUEPRINT, f), 'utf8')).not.toMatch(/ARC_(RPC|WS)_PORT/);
            });
        });
    });

    describe('Sync checker', () => {
        it('should report c1 metrics to the CWAgent namespace', () => {
            const src = fs.readFileSync(path.join(BLUEPRINT, 'user-data', 'syncchecker.sh'), 'utf8');

            expect(src).toContain('--namespace "CWAgent"');
            expect(src).toContain('put_metric c1_block_height');
            expect(src).toContain('put_metric c1_blocks_behind');
        });
    });

    describe('Authorship', () => {
        it('should not carry an Amazon copyright header in any shipped or test file', () => {
            const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
                e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
            const files = ['configurations', 'samples', 'user-data'].flatMap(d => walk(path.join(BLUEPRINT, d)));

            files.push(__filename);
            const amazonHeader = new RegExp(['Copyright', 'Amazon'].join(' '));
            files.forEach(f => {
                expect(fs.readFileSync(f, 'utf8')).not.toMatch(amazonHeader);
            });
        });
    });

    describe('Blueprint files', () => {
        it('should ship the required files', () => {
            ['package.json', 'README.md', 'user-data/node.sh', 'user-data/syncchecker.sh', 'user-data/common/prepare-arc.sh'].forEach(f => {
                expect(fs.existsSync(path.join(BLUEPRINT, f))).toBe(true);
            });
        });

        it('should have a file for every available configuration', () => {
            const protocolConfig = configLoader.loadProtocolConfig('arc');

            protocolConfig.availableConfigurations.forEach(config => {
                expect(fs.existsSync(path.join(BLUEPRINT, 'configurations', config.name))).toBe(true);
            });
        });

        it('should pin both client images to the configuration version', () => {
            const [, execution, consensus] = CONFIG.match(/^arc-execution-(\d+\.\d+\.\d+)-arc-consensus-(\d+\.\d+\.\d+)-full\.yml$/)!;
            const compose = fs.readFileSync(path.join(BLUEPRINT, 'configurations', CONFIG), 'utf8');

            expect(compose).toMatch(new RegExp(`arc-execution:${execution.replace(/\./g, '\\.')}\\b`));
            expect(compose).toMatch(new RegExp(`arc-consensus:${consensus.replace(/\./g, '\\.')}\\b`));
            expect(compose).not.toMatch(/:latest\b/);
        });
    });
});
