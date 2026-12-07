import { test } from "node:test";
import assert from "node:assert/strict";
import { parseHooks, matchHook, cgiResponse, cgiEnv, DEFAULT_HOOKS } from "./hooks.ts";

const FILE = `
# a comment
GET       /hello    run echo "hello from $(hostname)"
post      /deploy   run cd ~/site && git pull
GET,HEAD  /api/*    port 3000 node /root/api.js
*         /*        port 8080
`;

test("parse", () => {
	const { hooks, errors } = parseHooks(FILE);
	assert.deepEqual(errors, []);
	assert.equal(hooks.length, 4);
	assert.deepEqual(hooks[0].action, { kind: "run", cmd: `echo "hello from $(hostname)"` });
	assert.deepEqual(hooks[1].methods, ["POST"]);
	assert.deepEqual(hooks[2], { methods: ["GET", "HEAD"], path: "/api", prefix: true, action: { kind: "port", port: 3000, start: "node /root/api.js" }, line: 5 });
	assert.deepEqual(hooks[3].action, { kind: "port", port: 8080 });
});

test("parse errors name the line", () => {
	const { hooks, errors } = parseHooks("GET hello run x\nGET /x port 99999\nGET /y run\nGET /z fly away\n* /ok run true");
	assert.equal(hooks.length, 1);
	assert.equal(errors.length, 4);
	assert.match(errors[0], /^line 1: the path/);
	assert.match(errors[1], /^line 2: port/);
	assert.match(errors[2], /^line 3: run needs/);
	assert.match(errors[3], /^line 4: expected/);
});

test("match: first line wins; exact and prefix paths; methods", () => {
	const { hooks } = parseHooks(FILE);
	assert.equal(matchHook(hooks, "GET", "/hello")?.line, 3);
	assert.equal(matchHook(hooks, "POST", "/hello")?.line, 6);       // falls through to * /*
	assert.equal(matchHook(hooks, "GET", "/hello/x")?.line, 6);      // exact, not a prefix
	assert.equal(matchHook(hooks, "POST", "/deploy")?.line, 4);
	assert.equal(matchHook(hooks, "GET", "/api")?.line, 5);
	assert.equal(matchHook(hooks, "GET", "/api/users/1")?.line, 5);
	assert.equal(matchHook(hooks, "GET", "/apix")?.line, 6);         // /api/* is not /apix
	assert.equal(matchHook(hooks, "DELETE", "/api/users/1")?.line, 6);
	assert.equal(matchHook(parseHooks("GET /x run true").hooks, "GET", "/y"), null);
	assert.equal(matchHook(DEFAULT_HOOKS, "PUT", "/anything/at/all")?.action.kind, "port");
});

test("cgi response: plain output is text, a header block is parsed", () => {
	const enc = (s: string) => new TextEncoder().encode(s);
	const dec = (b: Uint8Array) => new TextDecoder().decode(b);
	const plain = cgiResponse(enc("hello\n\nworld"));
	assert.equal(plain.status, 200);
	assert.equal(dec(plain.body), "hello\n\nworld");
	const html = cgiResponse(enc("Content-Type: text/html\nX-Thing: 1\n\n<h1>hi</h1>"));
	assert.equal(html.status, 200);
	assert.deepEqual(html.headers, [["Content-Type", "text/html"], ["X-Thing", "1"]]);
	assert.equal(dec(html.body), "<h1>hi</h1>");
	const crlf = cgiResponse(enc("Status: 201 Created\r\nContent-Type: application/json\r\n\r\n{}"));
	assert.equal(crlf.status, 201);
	assert.equal(dec(crlf.body), "{}");
	const redirect = cgiResponse(enc("Location: /there\n\n"));
	assert.equal(redirect.status, 302);
	// A first line that merely looks like a header isn't one without Status/Content-Type/Location.
	assert.equal(dec(cgiResponse(enc("Note: just text\n\nmore")).body), "Note: just text\n\nmore");
});

test("cgi env", () => {
	const env = cgiEnv("POST", "/deploy", "?ref=main", [["content-type", "application/json"], ["x-github-event", "push"]]);
	assert.equal(env.REQUEST_METHOD, "POST");
	assert.equal(env.PATH_INFO, "/deploy");
	assert.equal(env.QUERY_STRING, "ref=main");
	assert.equal(env.CONTENT_TYPE, "application/json");
	assert.equal(env.HTTP_X_GITHUB_EVENT, "push");
});
