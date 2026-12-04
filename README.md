# @fgiova/undici-cookie-agent
[![NPM version](https://img.shields.io/npm/v/@fgiova/undici-cookie-agent.svg?style=flat)](https://www.npmjs.com/package/@fgiova/undici-cookie-agent)
![CI workflow](https://github.com/fgiova/undici-cookie-agent/actions/workflows/node.js.yml/badge.svg)
[![TypeScript](https://img.shields.io/badge/%3C%2F%3E-TypeScript-%230074c1.svg)](http://www.typescriptlang.org/)
[![Linted with Biome](https://img.shields.io/badge/Linted_with-Biome-60a5fa?style=flat&logo=biome)](https://biomejs.dev)
[![Maintainability](https://qlty.sh/gh/fgiova/projects/undici-cookie-agent/maintainability.svg)](https://qlty.sh/gh/fgiova/projects/undici-cookie-agent)
[![Code Coverage](https://qlty.sh/gh/fgiova/projects/undici-cookie-agent/coverage.svg)](https://qlty.sh/gh/fgiova/projects/undici-cookie-agent)


[tough-cookie](https://github.com/salesforce/tough-cookie) `CookieJar` support for [undici](https://github.com/nodejs/undici) 7 and 8.

A drop-in replacement for the undici part of [http-cookie-agent](https://github.com/3846masa/http-cookie-agent), which sends only one of several cookies that share a name on different paths ([3846masa/http-cookie-agent#1744](https://github.com/3846masa/http-cookie-agent/issues/1744)). This package sends all of them, as RFC 6265 §5.4 requires.

## Install

```sh
npm install @fgiova/undici-cookie-agent undici tough-cookie
```

Node.js >= 22.19, undici `^7 || ^8`, tough-cookie `^4 || ^5 || ^6` with a synchronous store (the default `MemoryCookieStore` is). With tough-cookie 4, TypeScript users also need `@types/tough-cookie`, because v4 ships no types.

## Usage

```js
import { CookieJar } from 'tough-cookie';
import { Agent, interceptors, request, fetch } from 'undici';
import { cookie, CookieAgent } from '@fgiova/undici-cookie-agent';

const jar = new CookieJar();

// As an interceptor. Put cookie() BEFORE interceptors.redirect().
const dispatcher = new Agent().compose(cookie({ jar }), interceptors.redirect({ maxRedirections: 5 }));
await request('https://example.com', { dispatcher });
await fetch('https://example.com', { dispatcher });

// Or as an Agent.
const agent = new CookieAgent({ cookies: { jar } });

// Without a jar, CookieAgent creates its own CookieJar.
const ownJarAgent = new CookieAgent();
```

## Behaviour

- Every jar cookie that matches the URL is sent, most specific path first. `r=root; Path=/` and `r=scoped; Path=/login` give `Cookie: r=scoped; r=root` on `/login/step`.
- A cookie passed in the request `Cookie` header replaces every jar cookie with the same name, on any path, and goes after the jar cookies. The header can be a string or an array, with any key case, in an object, a flat array or an iterable of pairs.
- No `Cookie` header is sent when there is nothing to send.
- The caller's request options and headers are not changed.
- `Set-Cookie` headers of every response are saved into the jar.
- The jar is validated once, when the interceptor or agent is created: an asynchronous store throws a `TypeError`, and so does a missing jar passed to `cookie()`. `CookieAgent` creates a new `CookieJar` when it gets none, so each such agent has its own jar.

### Compose order and redirects

`compose()` wraps left to right, so the last interceptor is the outermost. With `compose(cookie({ jar }), interceptors.redirect())` the cookie interceptor sees every redirect hop: it saves the `Set-Cookie` of each hop and sends the updated cookies on the next one. With `compose(interceptors.redirect(), cookie({ jar }))` it sees only the first request and the final response.

`fetch` follows redirects above the dispatcher, so every hop goes through the interceptor.

## Migrating from http-cookie-agent

```diff
-import { CookieAgent, cookie } from 'http-cookie-agent/undici';
+import { CookieAgent, cookie } from '@fgiova/undici-cookie-agent';
```

`CookieHandler` is not exported, and undici 6 is not supported. Unlike http-cookie-agent, `new CookieAgent()` without `cookies` is not a plain `Agent`: it handles cookies with a jar of its own.

Other differences, visible to whatever reads the request headers after `cookie()` (a `MockAgent` call history or reply callback, a later interceptor):

- When the jar has no cookie for the request and none is passed, no `Cookie` header is added. http-cookie-agent sends `cookie: ""`.
- Headers keep the shape the caller gave them: an object stays an object, a flat array stays a flat array. With no cookie to add or replace, they pass through untouched. An iterable of `[name, value]` pairs becomes an object, repeated names merged into an array value. http-cookie-agent always passes an object.
- On a redirect hop, undici's redirect interceptor passes the headers as a flat array, and this package keeps that shape.

## License

MIT
