import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

import Fastify, {
	type FastifyInstance,
	type FastifyReply,
	type FastifyRequest,
} from "fastify";
import { test } from "tap";
import { CookieJar } from "tough-cookie";
import {
	Agent,
	type Dispatcher,
	fetch,
	interceptors,
	MockAgent,
	request,
	upgrade,
} from "undici";

import { CookieAgent, cookie } from "../../src/index.ts";
import {
	DelayedAsyncCookieStore,
	type DelayedAsyncCookieStoreOptions,
} from "./async-store.ts";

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

const asyncJar = (options?: DelayedAsyncCookieStoreOptions) =>
	new CookieJar(new DelayedAsyncCookieStore(options));

const jarKinds: [string, () => CookieJar][] = [
	["synchronous", () => new CookieJar()],
	["asynchronous", () => asyncJar()],
];

const notReached = (t: { fail: (message: string) => void }) => async () => {
	t.fail("the request reached the server");
	return "";
};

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

		for (const [kind, createJar] of jarKinds) {
			t.test(
				`sends every same-name cookie across paths, most specific first (${kind} store)`,
				async (t) => {
					const { app, listen }: Context = t.context;

					app.get("/login/step", echoCookie);

					const origin = await listen();
					const jar = createJar();

					await jar.setCookie("r=root; Path=/", origin);
					await jar.setCookie("r=scoped; Path=/login", `${origin}/login/`);

					const res = await request(`${origin}/login/step`, {
						dispatcher: withCookies(jar),
					});

					t.equal(await res.body.text(), "r=scoped; r=root");
				},
			);

			t.test(
				`a passed cookie replaces every jar cookie with that name and goes last (${kind} store)`,
				async (t) => {
					const { app, listen }: Context = t.context;

					app.get("/login/step", echoCookie);

					const origin = await listen();
					const jar = createJar();

					await jar.setCookie("r=root; Path=/", origin);
					await jar.setCookie("r=scoped; Path=/login", `${origin}/login/`);
					await jar.setCookie("a=1", origin);

					const headers = { Cookie: "r=manual" };

					const res = await request(`${origin}/login/step`, {
						dispatcher: withCookies(jar),
						headers,
					});

					t.equal(await res.body.text(), "a=1; r=manual");
					t.same(headers, { Cookie: "r=manual" });
				},
			);
		}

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

		for (const [kind, createJar] of jarKinds) {
			t.test(
				`saves Set-Cookie from a redirect hop and sends it on the next hop (compose(cookie, redirect), ${kind} store)`,
				async (t) => {
					const { app, listen }: Context = t.context;

					redirectThenEcho(app);

					const origin = await listen();
					const jar = createJar();

					await jar.setCookie("r=root; Path=/", origin);

					const agent = new Agent().compose(
						cookie({ jar }),
						interceptors.redirect({ maxRedirections: 2 }),
					);

					const res = await request(`${origin}/login`, { dispatcher: agent });

					t.equal(await res.body.text(), "r=scoped; r=root");
					t.equal(
						await jar.getCookieString(`${origin}/login/step`),
						"r=scoped; r=root",
					);
				},
			);
		}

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
			"cookie() and CookieAgent share an asynchronous store",
			async (t) => {
				const { app, listen }: Context = t.context;

				app.get("/set", setCookie("k=v"));
				app.get("/echo", echoCookie);

				const origin = await listen();
				const jar = asyncJar();
				const agent = new CookieAgent({ cookies: { jar } });

				const empty = await request(`${origin}/echo`, { dispatcher: agent });

				t.equal(await empty.body.text(), "<none>");

				const set = await request(`${origin}/set`, {
					dispatcher: withCookies(jar),
				});
				await set.body.dump();

				const sent = await request(`${origin}/echo`, { dispatcher: agent });

				t.equal(await sent.body.text(), "k=v");

				await agent.close();
			},
		);

		t.test(
			"an asynchronous store holds the response until its cookies are saved, body intact",
			async (t) => {
				const { app, listen }: Context = t.context;
				const body = "x".repeat(1024 * 1024);

				app.get("/", async (_req, reply) =>
					reply.header("set-cookie", ["k1=v1", "k2=v2"]).send(body),
				);

				const origin = await listen();
				const jar = asyncJar();

				const res = await request(origin, { dispatcher: withCookies(jar) });

				t.equal(await jar.getCookieString(origin), "k1=v1; k2=v2");
				t.equal(await res.body.text(), body);
			},
		);

		t.test(
			"saves Set-Cookie from a HEAD response with an asynchronous store",
			async (t) => {
				const { app, listen }: Context = t.context;

				app.get("/", setCookie("k=v"));

				const origin = await listen();
				const jar = asyncJar();

				const res = await request(origin, {
					dispatcher: withCookies(jar),
					method: "HEAD",
				});
				await res.body.dump();

				t.equal(res.statusCode, 200);
				t.equal(await jar.getCookieString(origin), "k=v");
			},
		);

		t.test(
			"a failing asynchronous getCookies rejects the request before it is sent",
			async (t) => {
				const { app, listen }: Context = t.context;

				app.get("/", notReached(t));

				const origin = await listen();
				const jar = asyncJar({ failFindCookies: new Error("find failed") });
				const controller = new AbortController();

				await t.rejects(
					request(origin, {
						dispatcher: withCookies(jar),
						signal: controller.signal,
					}),
					{ message: "find failed" },
				);
			},
		);

		for (const method of ["GET", "HEAD"] as const) {
			t.test(
				`a failing asynchronous setCookie rejects the request (${method})`,
				async (t) => {
					const { app, listen }: Context = t.context;

					app.get("/", setCookie("k=v"));

					const origin = await listen();
					const jar = asyncJar({ failPutCookie: new Error("put failed") });

					await t.rejects(
						request(origin, { dispatcher: withCookies(jar), method }),
						{ message: "put failed" },
					);
				},
			);
		}

		t.test(
			"an abort while the asynchronous store looks up cookies rejects before the request is sent",
			async (t) => {
				const { app, listen }: Context = t.context;

				app.get("/", notReached(t));

				const origin = await listen();
				const jar = asyncJar({ delay: 100 });
				const controller = new AbortController();

				setTimeout(() => controller.abort(), 20);

				await t.rejects(
					request(origin, {
						dispatcher: withCookies(jar),
						signal: controller.signal,
					}),
					{ name: "AbortError" },
				);

				// Outlast the lookup: the request must still not be sent.
				await sleep(150);
			},
		);

		t.test(
			"an abort while the response waits for the asynchronous setCookie reports one error and delivers no response",
			async (t) => {
				const { app, listen }: Context = t.context;

				app.get("/", async (_req, reply) =>
					reply.header("set-cookie", "k=v").send("body"),
				);

				const origin = await listen();
				const store = new DelayedAsyncCookieStore({ delay: 50 });
				const jar = new CookieJar(store);
				const events: string[] = [];
				const reason = new Error("stop");
				let requestController: Dispatcher.DispatchController | undefined;

				const failed = new Promise<void>((resolve) => {
					// onRequestStart marks a new-style handler: undici 7 would wrap it as a legacy one.
					new Agent().compose(cookie({ jar })).dispatch(
						{ origin, path: "/", method: "GET" },
						{
							onRequestStart: (controller) => {
								requestController = controller;
							},
							onResponseStart: () => {
								events.push("start");
							},
							onResponseData: () => {
								events.push("data");
							},
							onResponseEnd: () => {
								events.push("end");
							},
							onResponseError: (_controller, error) => {
								events.push(`error:${error === reason}`);
								resolve();
							},
						},
					);
				});

				// The response is held: its Set-Cookie is being saved, the downstream has seen nothing.
				await store.putStarted;
				requestController?.abort(reason);
				await failed;

				await store.putFinished;
				// Let the held response's continuation run.
				await sleep(20);

				t.same(events, ["error:true"]);
				t.equal(await jar.getCookieString(origin), "k=v");
			},
		);

		for (const [label, endQueued, expectedResumes] of [
			["the end queued with it: no resume once the stream is over", true, 0],
			["the end arriving later: resumes the paused response once", false, 1],
		] as const) {
			t.test(
				`replays a response that arrived before the asynchronous setCookie finished in order, with ${label}`,
				async (t) => {
					const store = new DelayedAsyncCookieStore({ delay: 20 });
					const jar = new CookieJar(store);
					const events: string[] = [];
					let pauses = 0;
					let resumes = 0;

					const controller: Dispatcher.DispatchController = {
						aborted: false,
						paused: false,
						reason: null,
						rawHeaders: [],
						rawTrailers: [],
						abort() {},
						pause() {
							pauses++;
						},
						resume() {
							resumes++;
						},
					};

					const done = new Promise<void>((resolve) => {
						const fakeDispatch: Dispatcher["dispatch"] = (
							_options,
							handler,
						) => {
							handler.onResponseStart?.(
								controller,
								200,
								{ "set-cookie": "k=v" },
								"OK",
							);
							handler.onResponseData?.(controller, Buffer.from("a"));

							if (endQueued) {
								handler.onResponseEnd?.(controller, {});
							} else {
								void (async () => {
									await store.putFinished;
									// Let the held response's continuation run first.
									await sleep(10);
									handler.onResponseEnd?.(controller, {});
								})();
							}

							return true;
						};

						cookie({ jar })(fakeDispatch)(
							{ origin: "http://127.0.0.1:1", path: "/", method: "GET" },
							{
								onRequestStart: () => {},
								onResponseStart: () => {
									events.push("start");
								},
								onResponseData: () => {
									events.push("data");
								},
								onResponseEnd: () => {
									events.push("end");
									resolve();
								},
							},
						);
					});

					await done;

					t.same(events, ["start", "data", "end"]);
					t.equal(pauses, 1);
					t.equal(resumes, expectedResumes);
				},
			);
		}

		const earlyErrors: [
			string,
			() => { jar: CookieJar; signal?: AbortSignal },
			{ aborted: boolean; message: string; isReason: boolean },
		][] = [
			[
				"a failing getCookies",
				() => ({
					jar: asyncJar({ failFindCookies: new Error("find failed") }),
				}),
				{ aborted: false, message: "find failed", isReason: false },
			],
			[
				"an already-aborted signal",
				() => ({
					jar: asyncJar(),
					signal: AbortSignal.abort(new Error("aborted")),
				}),
				{ aborted: true, message: "aborted", isReason: true },
			],
		];
		for (const [label, setup, expected] of earlyErrors) {
			t.test(
				`reports ${label} before the dispatch with an inert controller`,
				async (t) => {
					const { jar, signal } = setup();
					const options: Dispatcher.RequestOptions = {
						origin: "http://127.0.0.1:1",
						path: "/",
						method: "GET",
						signal,
					};

					const { controller, error } = await new Promise<{
						controller: Dispatcher.DispatchController;
						error: Error;
					}>((resolve) => {
						// onRequestStart marks a new-style handler: undici 7 would wrap it as a legacy one.
						withCookies(jar).dispatch(options, {
							onRequestStart: () => {},
							onResponseError: (controller, error) =>
								resolve({ controller, error }),
						});
					});

					controller.pause();
					controller.resume();
					controller.abort(new Error("ignored"));

					t.equal(error.message, expected.message);
					t.equal(controller.aborted, expected.aborted);
					t.equal(controller.paused, false);
					t.equal(controller.reason, expected.isReason ? error : null);
				},
			);
		}

		t.test(
			"keeps a downstream pause made in onResponseStart with an asynchronous store",
			async (t) => {
				const { app, listen }: Context = t.context;

				app.get("/", async () => "body");

				const origin = await listen();
				const events: string[] = [];
				let paused: Dispatcher.DispatchController | undefined;

				const done = new Promise<void>((resolve) => {
					// onRequestStart marks a new-style handler: undici 7 would wrap it as a legacy one.
					new Agent().compose(cookie({ jar: asyncJar() })).dispatch(
						{ origin, path: "/", method: "GET" },
						{
							onRequestStart: () => {},
							onResponseStart: (controller) => {
								paused = controller;
								controller.pause();
								events.push(
									`start rawHeaders:${Array.isArray(controller.rawHeaders)}`,
								);
							},
							onResponseData: () => {
								events.push("data");
							},
							onResponseEnd: (controller) => {
								events.push(
									`end rawTrailers:${Array.isArray(controller.rawTrailers)} reason:${controller.reason}`,
								);
								resolve();
							},
						},
					);
				});

				await sleep(300);

				t.strictSame(events, ["start rawHeaders:true"]);

				paused?.resume();
				await done;

				t.strictSame(events, [
					"start rawHeaders:true",
					"data",
					"end rawTrailers:true reason:null",
				]);
			},
		);

		t.test(
			"fetch saves and sends cookies with an asynchronous store",
			async (t) => {
				const { app, listen }: Context = t.context;

				app.get("/set", async (_req, reply) =>
					reply.header("set-cookie", "k=v").header("x-test", "1").send("saved"),
				);
				app.get("/echo", echoCookie);

				const origin = await listen();
				const dispatcher = withCookies(asyncJar());

				const set = await fetch(`${origin}/set`, { dispatcher });

				t.equal(set.headers.get("x-test"), "1");
				t.equal(await set.text(), "saved");

				const sent = await fetch(`${origin}/echo`, {
					dispatcher,
					headers: { cookie: "c=1" },
				});

				t.equal(await sent.text(), "k=v; c=1");
			},
		);

		t.test(
			"fetch aborted while the asynchronous store looks up cookies rejects",
			async (t) => {
				const { app, listen }: Context = t.context;

				app.get("/", notReached(t));

				const origin = await listen();
				const jar = asyncJar({ delay: 100 });
				const controller = new AbortController();

				setTimeout(() => controller.abort(), 20);

				await t.rejects(
					fetch(origin, {
						dispatcher: withCookies(jar),
						signal: controller.signal,
					}),
					{ name: "AbortError" },
				);

				// Outlast the lookup: the request must still not be sent.
				await sleep(150);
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
