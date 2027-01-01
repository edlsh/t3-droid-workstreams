import assert from 'node:assert/strict';
import { test } from 'node:test';
import { daemonEnv } from '../src/daemon.ts';

test('the daemon, whose agents run shell commands, inherits no keys from T3', () => {
  const env = { PATH: '/bin', HOME: '/h', LC_ALL: 'C', FACTORY_API_KEY: 'k', SOME_TOKEN: 's', T3CODE_THREAD_ID: 't', NODE_OPTIONS: '--x' };
  assert.deepEqual(daemonEnv(env, '/bin/droid'), { PATH: '/bin', HOME: '/h', LC_ALL: 'C' });
});

test('the folder of droid is not added to a PATH that has it, nor to a missing one, where it would hide the system commands', () => {
  assert.deepEqual(daemonEnv({ PATH: '/opt:/bin' }, '/opt/droid'), { PATH: '/opt:/bin' });
  assert.deepEqual(daemonEnv({ HOME: '/h' }, '/opt/droid'), { HOME: '/h' });
});

test('the daemon inherits corporate proxy, custom CA, and Linux D-Bus variables without leaking secrets', () => {
  const expected = {
    PATH: '/bin',
    HTTP_PROXY: 'http://proxy.example.com:8080',
    HTTPS_PROXY: 'http://proxy.example.com:8443',
    NO_PROXY: 'localhost,127.0.0.1',
    http_proxy: 'http://proxy.example.com:8080',
    https_proxy: 'http://proxy.example.com:8443',
    no_proxy: 'localhost',
    SSL_CERT_FILE: '/etc/ssl/certs/corp-ca.pem',
    NODE_EXTRA_CA_CERTS: '/etc/ssl/certs/corp-ca.pem',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
  };
  assert.deepEqual(daemonEnv({ ...expected, FACTORY_API_KEY: 'secret-key-value', EXTRA_SECRET: 'nope' }, '/bin/droid'), expected);
});
