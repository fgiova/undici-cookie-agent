import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";

import Fastify, {
	type FastifyInstance,
	type FastifyReply,
	type FastifyRequest,
} from "fastify";
import { test } from "tap";
import { CookieJar, MemoryCookieStore } from "tough-cookie";
import {
	Agent,
	fetch,
	interceptors,
	MockAgent,
	request,
	upgrade,
} from "undici";

import { CookieAgent, cookie } from "../../src/index.ts";

const echoCookie = async (req: FastifyRequest) =>
	req.headers.cookie ?? "<none>";

function setCookie(value: string | string[]) {
	return async (_req: FastifyRequest, reply: FastifyReply) =>
		reply.header("set-cookie", value).send();
}

type Context = { app: FastifyInstance; listen: () => Promise<string> };

function redirectThenEcho(app: FastifyInstance): void {
	app.get("/login", async (_req, reply) =>
		reply.header("set-cookie", "r=scoped; Path=/login").redirect("/login/step"),
	);
	app.get("/login/step", echoCookie);
}

const withCookies = (jar: CookieJar) => new Agent().compose(cookie({ jar }));

export function suite(undiciMajor: number): void {
	test(`undici ${undiciMajor}`, async (t) => {
		t.beforeEach((t) => {
			const app = Fastify();

			t.context = {
				app,
				listen: async () => {
					await app.ready();
					await app.listen({ host: "127.0.0.1", port: 0 });
					return `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
				},
			};
		});

		t.afterEach((t) => t.context.app.close());

		t.test("runs against the expected undici major", async (t) => {
			const { version } = createRequire(import.meta.url)("undici/package.json");
			t.equal(Number(version.split(".")[0]), undiciMajor);
		});

		t.test(
			"sends every same-name cookie across paths, most specific first",
			async (t) => {
				const { app, listen }: Context = t.context;

				app.get("/login/step", echoCookie);

				const origin = await listen();
				const jar = new CookieJar();

				jar.setCookieSync("r=root; Path=/", origin);
				jar.setCookieSync("r=scoped; Path=/login", `${origin}/login/`);

				const res = await request(`${origin}/login/step`, {
					dispatcher: withCookies(jar),
				});

				t.equal(await res.body.text(), "r=scoped; r=root");
			},
		);

		t.test(
			"a passed cookie replaces every jar cookie with that name and goes last",
			async (t) => {
				const { app, listen }: Context = t.context;

				app.get("/login/step", echoCookie);

				const origin = await listen();
				const jar = new CookieJar();

				jar.setCookieSync("r=root; Path=/", origin);
				jar.setCookieSync("r=scoped; Path=/login", `${origin}/login/`);
				jar.setCookieSync("a=1", origin);

				const res = await request(`${origin}/login/step`, {
					dispatcher: withCookies(jar),
					headers: { Cookie: "r=manual" },
				});

				t.equal(await res.body.text(), "a=1; r=manual");
			},
		);

		const headerShapes: [string, unknown][] = [
			[
				"object, array value, any case",
				{
					COOKIE: ["x=1", null, "r=manual"],
					"X-Other": "y",
					"x-undefined": undefined,
				},
			],
			["flat array", ["cookie", "x=1", "Cookie", "r=manual", "x-other", "y"]],
			[
				"array of pairs",
				[
					["Cookie", "x=1"],
					["cookie", "r=manual"],
					["x-other", "y"],
				],
			],
			[
				"iterable of pairs",
				new Map([
					["Cookie", "x=1; r=manual"],
					["x-other", "y"],
				]),
			],
		];
		for (const [label, headers] of headerShapes) {
			t.test(
				`reads passed cookies from headers given as ${label}`,
				async (t) => {
					const { app, listen }: Context = t.context;

					app.get("/", async (req) => ({
						cookie: req.headers.cookie,
						other: req.headers["x-other"],
						undef: req.headers["x-undefined"],
					}));

					const origin = await listen();
					const jar = new CookieJar();

					jar.setCookieSync("r=root", origin);
					jar.setCookieSync("a=1", origin);

					const res = await request(origin, {
						dispatcher: withCookies(jar),
						headers: headers as never,
					});

					t.same(await res.body.json(), {
						cookie: "a=1; x=1; r=manual",
						other: "y",
					});
				},
			);
		}

		for (const headers of [
			["x-multi", "a", "X-Multi", "b", "x-multi", "c"],
			{ "X-Multi": ["a", "b", "c"] },
		]) {
			t.test(
				`keeps repeated non-cookie headers (${Array.isArray(headers) ? "flat array" : "array value"})`,
				async (t) => {
					const { app, listen }: Context = t.context;

					app.get("/", async (req) => req.raw.headersDistinct["x-multi"]);

					const origin = await listen();

					const res = await request(origin, {
						dispatcher: withCookies(new CookieJar()),
						headers,
					});

					t.same(await res.body.json(), ["a", "b", "c"]);
				},
			);
		}

		t.test("keeps empty and zero header values", async (t) => {
			const { app, listen }: Context = t.context;

			app.get("/", async (req) => ({
				empty: req.headers["x-empty"],
				zero: req.headers["x-zero"],
			}));

			const origin = await listen();
			const res = await request(origin, {
				dispatcher: withCookies(new CookieJar()),
				headers: { "x-empty": "", "x-zero": 0 } as never,
			});

			t.same(await res.body.json(), { empty: "", zero: "0" });
		});

		t.test("rejects a headers array of odd length", async (t) => {
			await t.rejects(
				request("http://127.0.0.1:1", {
					dispatcher: withCookies(new CookieJar()),
					headers: ["cookie"] as never,
				}),
				{ message: "headers array must be even" },
			);
		});

		t.test(
			"omits the Cookie header when there is nothing to send",
			async (t) => {
				const { app, listen }: Context = t.context;

				app.get("/", echoCookie);

				const origin = await listen();

				const res = await request(origin, {
					dispatcher: withCookies(new CookieJar()),
				});

				t.equal(await res.body.text(), "<none>");
			},
		);

		t.test("does not mutate the caller's headers", async (t) => {
			const { app, listen }: Context = t.context;

			app.get("/", echoCookie);

			const origin = await listen();
			const jar = new CookieJar();

			jar.setCookieSync("a=1", origin);

			const headers = { Cookie: "b=2" };

			const res = await request(origin, {
				dispatcher: withCookies(jar),
				headers,
			});
			await res.body.dump();

			t.same(headers, { Cookie: "b=2" });
		});

		const downstreamShapes: [string, unknown, unknown][] = [
			[
				"an object stays an object",
				{ "content-type": "text/plain", Cookie: "b=2" },
				{ "content-type": "text/plain", cookie: "a=1; b=2" },
			],
			[
				"a flat array stays a flat array",
				["content-type", "text/plain", "Cookie", "b=2"],
				["content-type", "text/plain", "cookie", "a=1; b=2"],
			],
			[
				"an iterable becomes an object",
				new Map([
					["content-type", "text/plain"],
					["Cookie", "b=2"],
				]),
				{ "content-type": "text/plain", cookie: "a=1; b=2" },
			],
			[
				"an array of pairs becomes an object, repeats merged",
				[
					["x-multi", "a"],
					["x-multi", "b"],
					["Cookie", "b=2"],
				],
				{ "x-multi": ["a", "b"], cookie: "a=1; b=2" },
			],
			["no headers become an object", undefined, { cookie: "a=1" }],
		];
		for (const [label, headers, expected] of downstreamShapes) {
			t.test(`downstream header shape: ${label}`, async (t) => {
				const origin = "https://shape.test";
				const mock = new MockAgent({ enableCallHistory: true });
				const jar = new CookieJar();

				mock.disableNetConnect();
				mock.get(origin).intercept({ path: "/" }).reply(200, "ok");
				jar.setCookieSync("a=1", origin);

				const res = await mock.compose(cookie({ jar })).request({
					origin,
					path: "/",
					method: "GET",
					headers: headers as never,
				});
				await res.body.dump();

				t.same(mock.getCallHistory()?.firstCall()?.headers, expected);
				t.equal(
					Array.isArray(mock.getCallHistory()?.firstCall()?.headers),
					Array.isArray(expected),
				);
			});
		}

		for (const headers of [
			{ "content-type": "text/plain" },
			["content-type", "text/plain"],
			undefined,
		]) {
			t.test(
				`passes ${Array.isArray(headers) ? "a flat array" : typeof headers} through untouched when there is no cookie`,
				async (t) => {
					const seen: unknown[] = [];
					const mock = new MockAgent();

					mock.disableNetConnect();
					mock.get("https://none.test").intercept({ path: "/" }).reply(200);

					const res = await mock
						.compose(
							(dispatch) => (opts, handler) => {
								seen.push(opts.headers);
								return dispatch(opts, handler);
							},
							cookie({ jar: new CookieJar() }),
						)
						.request({
							origin: "https://none.test",
							path: "/",
							method: "GET",
							headers,
						});
					await res.body.dump();

					t.equal(seen[0], headers);
				},
			);
		}

		t.test(
			"keeps the caller's object on the first hop; redirect hops keep undici's flat array",
			async (t) => {
				const origin = "https://redirect.test";
				const mock = new MockAgent({ enableCallHistory: true });

				mock.disableNetConnect();
				mock
					.get(origin)
					.intercept({ path: "/a", method: "POST" })
					.reply(302, "", {
						headers: { location: "/b", "set-cookie": "s=1; Path=/" },
					});
				mock.get(origin).intercept({ path: "/b" }).reply(200, "ok");

				const res = await mock
					.compose(
						cookie({ jar: new CookieJar() }),
						interceptors.redirect({ maxRedirections: 5 }),
					)
					.request({
						origin,
						method: "POST",
						path: "/a",
						headers: { "content-type": "application/x-www-form-urlencoded" },
						body: "x=1",
					});
				await res.body.dump();

				const [first, second] = mock.getCallHistory()?.calls() ?? [];

				t.same(first?.headers, {
					"content-type": "application/x-www-form-urlencoded",
				});
				t.ok(Array.isArray(second?.headers));
				t.same([second?.headers].flat().slice(-2), ["cookie", "s=1"]);
			},
		);

		t.test("saves every Set-Cookie header into the jar", async (t) => {
			const { app, listen }: Context = t.context;

			app.get("/", setCookie(["k1=v1", "k2=v2; Path=/p"]));

			const origin = await listen();
			const jar = new CookieJar();

			const res = await request(origin, { dispatcher: withCookies(jar) });
			await res.body.dump();

			t.equal(jar.getCookieStringSync(`${origin}/p/x`), "k2=v2; k1=v1");
		});

		t.test(
			"saves Set-Cookie from a redirect hop and sends it on the next hop (compose(cookie, redirect))",
			async (t) => {
				const { app, listen }: Context = t.context;

				redirectThenEcho(app);

				const origin = await listen();
				const jar = new CookieJar();

				jar.setCookieSync("r=root; Path=/", origin);

				const agent = new Agent().compose(
					cookie({ jar }),
					interceptors.redirect({ maxRedirections: 2 }),
				);

				const res = await request(`${origin}/login`, { dispatcher: agent });

				t.equal(await res.body.text(), "r=scoped; r=root");
				t.equal(
					jar.getCookieStringSync(`${origin}/login/step`),
					"r=scoped; r=root",
				);
			},
		);

		// compose() wraps left to right, so the last interceptor is the outermost and only sees the first hop.
		t.test(
			"compose(redirect, cookie) sees only the first hop (documented limitation)",
			async (t) => {
				const { app, listen }: Context = t.context;

				redirectThenEcho(app);

				const origin = await listen();
				const jar = new CookieJar();

				jar.setCookieSync("r=root; Path=/", origin);

				const agent = new Agent().compose(
					interceptors.redirect({ maxRedirections: 2 }),
					cookie({ jar }),
				);

				const res = await request(`${origin}/login`, { dispatcher: agent });

				t.equal(await res.body.text(), "r=root");
				t.equal(jar.getCookieStringSync(`${origin}/login/step`), "r=root");
			},
		);

		t.test("works with fetch and its built-in redirect handling", async (t) => {
			const { app, listen }: Context = t.context;

			redirectThenEcho(app);

			const origin = await listen();
			const jar = new CookieJar();

			jar.setCookieSync("r=root; Path=/", origin);

			const res = await fetch(`${origin}/login`, {
				dispatcher: withCookies(jar),
			});

			t.equal(await res.text(), "r=scoped; r=root");
		});

		t.test("sends request bodies", async (t) => {
			const { app, listen }: Context = t.context;

			app.post("/", async (req) => `${req.headers.cookie}|${req.body}`);

			const origin = await listen();
			const jar = new CookieJar();

			jar.setCookieSync("a=1", origin);

			const viaRequest = await request(origin, {
				dispatcher: new Agent().compose(
					cookie({ jar }),
					interceptors.redirect({ maxRedirections: 1 }),
				),
				method: "POST",
				headers: { "content-type": "text/plain" },
				body: "payload",
			});

			const viaFetch = await fetch(origin, {
				dispatcher: withCookies(jar),
				method: "POST",
				body: "payload",
			});

			t.equal(await viaRequest.body.text(), "a=1|payload");
			t.equal(await viaFetch.text(), "a=1|payload");
		});

		t.test("passes upgrades through", async (t) => {
			const { app, listen }: Context = t.context;

			app.server.on("upgrade", (req, socket) => {
				socket.end(
					`HTTP/1.1 101 Switching Protocols\r\nUpgrade: test\r\nConnection: Upgrade\r\nX-Cookie: ${req.headers.cookie}\r\n\r\n`,
				);
			});

			const origin = await listen();
			const jar = new CookieJar();

			jar.setCookieSync("a=1", origin);

			const { headers, socket } = await upgrade(origin, {
				dispatcher: withCookies(jar),
				protocol: "test",
			});

			socket.destroy();

			t.equal(headers["x-cookie"], "a=1");
		});

		const agentOptions: [string, () => CookieAgent.Options | undefined][] = [
			["a passed jar", () => ({ cookies: { jar: new CookieJar() } })],
			["no options", () => undefined],
			["no cookies option", () => ({})],
			["cookies without a jar", () => ({ cookies: {} })],
		];
		for (const [label, options] of agentOptions) {
			t.test(`CookieAgent sends and saves cookies (${label})`, async (t) => {
				const { app, listen }: Context = t.context;

				app.get("/set", setCookie("k=v"));
				app.get("/echo", echoCookie);

				const origin = await listen();
				const agent = new CookieAgent(options());

				const first = await request(`${origin}/set`, { dispatcher: agent });
				await first.body.dump();

				const second = await request(`${origin}/echo`, { dispatcher: agent });

				t.equal(await second.body.text(), "k=v");
			});
		}

		t.test(
			"CookieAgent instances do not share the jar they create",
			async (t) => {
				const { app, listen }: Context = t.context;

				app.get("/set", setCookie("k=v"));
				app.get("/echo", echoCookie);

				const origin = await listen();

				const first = await request(`${origin}/set`, {
					dispatcher: new CookieAgent(),
				});
				await first.body.dump();

				const second = await request(`${origin}/echo`, {
					dispatcher: new CookieAgent(),
				});

				t.equal(await second.body.text(), "<none>");
			},
		);

		t.test(
			"CookieAgent is a CookieAgent and composes with interceptors.redirect",
			async (t) => {
				const { app, listen }: Context = t.context;

				redirectThenEcho(app);

				const origin = await listen();
				const jar = new CookieJar();
				jar.setCookieSync("r=root; Path=/", origin);
				const agent = new CookieAgent({ cookies: { jar } });

				const res = await request(`${origin}/login`, {
					dispatcher: agent.compose(
						interceptors.redirect({ maxRedirections: 2 }),
					),
				});

				t.ok(agent instanceof CookieAgent);
				t.equal(await res.body.text(), "r=scoped; r=root");

				await agent.close();
			},
		);

		t.test(
			"rejects a missing jar when the interceptor is created",
			async (t) => {
				t.throws(
					() => cookie({} as never),
					new TypeError("invalid cookies.jar"),
				);
			},
		);

		t.test(
			"rejects an asynchronous store when the interceptor is created",
			async (t) => {
				const store = new MemoryCookieStore();
				store.synchronous = false;

				const message = "an asynchronous cookie store is not supported.";

				t.throws(() => cookie({ jar: new CookieJar(store) }), { message });
				t.throws(
					() => new CookieAgent({ cookies: { jar: new CookieJar(store) } }),
					{ message },
				);
			},
		);

		t.test("a failing getCookiesSync rejects the request", async (t) => {
			const { app, listen }: Context = t.context;

			app.get("/", echoCookie);

			const origin = await listen();
			const jar = new CookieJar();

			jar.getCookiesSync = () => {
				throw new Error("boom");
			};

			await t.rejects(request(origin, { dispatcher: withCookies(jar) }), {
				message: "boom",
			});
		});

		t.test("a failing setCookieSync rejects the request", async (t) => {
			const { app, listen }: Context = t.context;

			app.get("/", setCookie("k=v"));

			const origin = await listen();
			const jar = new CookieJar();

			jar.setCookieSync = () => {
				throw new Error("boom");
			};

			await t.rejects(request(origin, { dispatcher: withCookies(jar) }), {
				message: "boom",
			});
		});

		t.test("keeps the origin host when the path starts with //", async (t) => {
			const { app, listen }: Context = t.context;

			app.get("/*", async (req, reply) => {
				reply.header("set-cookie", "fresh=1");
				return req.headers.cookie;
			});

			const origin = await listen();
			const jar = new CookieJar();

			jar.setCookieSync("own=1", origin);
			jar.setCookieSync("leak=1", "http://other.example/");

			const url = `${origin}//other.example/x`;
			const res = await request(url, {
				dispatcher: withCookies(jar),
			});

			t.equal(await res.body.text(), "own=1");
			t.match(jar.getCookieStringSync(url), "fresh=1");
			t.equal(jar.getCookieStringSync("http://other.example/"), "leak=1");
		});
	});
}
