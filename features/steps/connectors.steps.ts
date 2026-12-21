// Settings › Connectors (features/connectors.feature). Its lines are what it
// draws: the heading first, then "<service>: <state>" with its
// button in brackets, and its message under it, indented.
import { Given, Then } from '@cucumber/cucumber';
import type { ThreadbearWorld } from '../support/world.ts';

Then("Settings › Connectors' heading is {string}", async function (this: ThreadbearWorld, heading: string) {
  await this.until(`Connectors headed "${heading}"`, (d) => d.connectors?.lines[0] === heading);
});

Then('Settings › Connectors lists {string}', async function (this: ThreadbearWorld, line: string) {
  await this.until(`"${line}" in Connectors`, (d) => d.connectors?.lines.includes(line));
});

Then("Settings › Connectors doesn't list {string}", async function (this: ThreadbearWorld, line: string) {
  await this.until(`no "${line}" in Connectors`, (d) => d.connectors !== undefined && !d.connectors.lines.includes(line));
});

Given('I have no connectors yet', async function (this: ThreadbearWorld) {
  const services = [['gmail', 'Gmail'], ['deepwiki', 'DeepWiki']].map(([id, title]) => ({ id, title, state: 'disabled', enabled: false }));
  await this.app.do({ cmd: 'mock', method: 'connectors', params: { state: 'off', shared: { state: 'available', services } } });
});

// Slack works only through an app the user makes (setup: "agent").
Given('Slack needs an app of my own', async function (this: ThreadbearWorld) {
  const services = [
    ...[['gmail', 'Gmail'], ['deepwiki', 'DeepWiki']].map(([id, title]) => ({ id, title, state: 'disabled', enabled: false })),
    { id: 'slack', title: 'Slack', state: 'disabled', enabled: false, setup: 'agent' },
  ];
  await this.app.do({ cmd: 'mock', method: 'connectors', params: { state: 'off', shared: { state: 'available', services } } });
});

Given('the same host reports my connectors both ways', async function (this: ThreadbearWorld) {
  const services = [
    { id: 'gmail', title: 'Gmail (Personal)', state: 'connected', enabled: true },
    { id: 'second', title: 'Gmail (Work)', state: 'signed_out', enabled: true },
    { id: 'custom', title: 'Team docs', state: 'connected', enabled: true },
  ];
  const shared = { state: 'remote', origin: 'https://mac-mini.example.ts.net:8443/', services };
  await this.app.do({ cmd: 'mock', method: 'connectors', params: { services, shared } });
});
