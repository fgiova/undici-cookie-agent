import type { Duplex } from "node:stream";

import { type Cookie, CookieJar } from "tough-cookie";
import { Agent, type Dispatcher } from "undici";

type IncomingHttpHeaders = Parameters<
	NonNullable<Dispatcher.DispatchHandler["onResponseStart"]>
>[2];

export interface CookieOptions {
	jar: CookieJar;
}

function validateCookieOptions(options: CookieOptions | undefined): CookieJar {
	const jar = options?.jar;

	if (typeof jar?.getCookiesSync !== "function") {
		throw new TypeError("invalid cookies.jar");
	}

	return jar;
}

type RequestHeaders = Dispatcher.DispatchOptions["headers"];

const isCookieName = (name: string) => name.toLowerCase() === "cookie";

// undici accepts headers as an object, a flat [name, value, ...] array or an iterable of [name, value] pairs
// (an array of tuples included, told apart by its first item). The result keeps the caller's shape, except
// an iterable, which may be readable only once: it becomes an object, repeated names merged into arrays.
// The headers are read at once, before an async store answers; the returned function adds the jar cookies.
function withCookieHeader(
	input: RequestHeaders,
): (jarCookies: Cookie[]) => RequestHeaders {
	const flat = Array.isArray(input) && !Array.isArray(input[0]);
	const pairs: [string, unknown][] = [];

	if (flat) {
		if (input.length % 2 !== 0) {
			throw new TypeError("headers array must be even");
		}

		for (let i = 0; i < input.length; i += 2) {
			pairs.push([String(input[i]), input[i + 1]]);
		}
	} else if (input) {
		const entries =
			Symbol.iterator in input
				? (input as Iterable<[unknown, unknown]>)
				: Object.entries(input);

		for (const [name, value] of entries) {
			pairs.push([String(name), value]);
		}
	}

	const passed = pairs.reduce<string[]>((items, [name, value]) => {
		if (isCookieName(name)) {
			for (const item of Array.isArray(value) ? value : [value]) {
				if (typeof item === "string" || typeof item === "number") {
					items.push(String(item));
				}
			}
		}

		return items;
	}, []);
	const iterable = !flat && input != null && Symbol.iterator in input;
	const hasCookie = pairs.some(([name]) => isCookieName(name));

	return (jarCookies) => {
		const cookieHeader = createCookieHeaderValue(jarCookies, passed);

		if (cookieHeader === "" && !iterable && !hasCookie) {
			return input;
		}

		const headers = pairs.filter(([name]) => !isCookieName(name));

		if (cookieHeader !== "") {
			headers.push(["cookie", cookieHeader]);
		}

		if (flat) {
			return headers.flat() as string[];
		}

		const merged = new Map<string, unknown>();

		for (const [name, value] of headers) {
			merged.set(
				name,
				merged.has(name) ? [merged.get(name), value].flat() : value,
			);
		}

		return Object.fromEntries(merged) as RequestHeaders;
	};
}

// RFC 6265 §5.4: send every matching jar cookie, most specific path first; a caller-passed cookie replaces
// every jar cookie with its name, whatever the path.
function createCookieHeaderValue(
	jarCookies: Cookie[],
	passed: string[],
): string {
	const passedPairs = passed.reduce<string[]>((pairs, value) => {
		for (const pair of value.split(";")) {
			const trimmed = pair.trim();

			if (trimmed !== "") {
				pairs.push(trimmed);
			}
		}
		return pairs;
	}, []);

	const passedNames = new Set(
		passedPairs.map((pair) => pair.split("=", 1)[0].trim()),
	);

	const jarPairs = jarCookies.reduce<string[]>((pairs, cookie) => {
		if (!passedNames.has(cookie.key)) {
			pairs.push(cookie.cookieString());
		}

		return pairs;
	}, []);

	return [...jarPairs, ...passedPairs].join("; ");
}

const toList = (value: string | string[] | undefined): string[] =>
	value === undefined ? [] : Array.isArray(value) ? value : [value];

class CookieHandler implements Dispatcher.DispatchHandler {
	protected readonly jar: CookieJar;
	protected readonly requestUrl: string;
	protected readonly handler: Dispatcher.DispatchHandler;

	constructor(
		jar: CookieJar,
		requestUrl: string,
		handler: Dispatcher.DispatchHandler,
	) {
		this.jar = jar;
		this.requestUrl = requestUrl;
		this.handler = handler;
	}

	onRequestStart(
		controller: Dispatcher.DispatchController,
		context: unknown,
	): void {
		this.handler.onRequestStart?.(controller, context);
	}

	onRequestUpgrade(
		controller: Dispatcher.DispatchController,
		statusCode: number,
		headers: IncomingHttpHeaders,
		socket: Duplex,
	): void {
		this.handler.onRequestUpgrade?.(controller, statusCode, headers, socket);
	}

	onResponseStart(
		controller: Dispatcher.DispatchController,
		statusCode: number,
		headers: IncomingHttpHeaders,
		statusMessage?: string,
	): void {
		for (const setCookie of toList(headers["set-cookie"])) {
			this.jar.setCookieSync(setCookie, this.requestUrl, {
				ignoreError: true,
			});
		}

		this.handler.onResponseStart?.(
			controller,
			statusCode,
			headers,
			statusMessage,
		);
	}

	onResponseData(
		controller: Dispatcher.DispatchController,
		chunk: Buffer,
	): void {
		this.handler.onResponseData?.(controller, chunk);
	}

	onResponseEnd(
		controller: Dispatcher.DispatchController,
		trailers: IncomingHttpHeaders,
	): void {
		this.handler.onResponseEnd?.(controller, trailers);
	}

	onResponseError(
		controller: Dispatcher.DispatchController,
		error: Error,
	): void {
		this.handler.onResponseError?.(controller, error);
	}

	onResponseStarted(): void {
		this.handler.onResponseStarted?.();
	}

	onBodySent(chunk: Buffer): void {
		this.handler.onBodySent?.(chunk);
	}

	onRequestSent(): void {
		this.handler.onRequestSent?.();
	}
}

// Holds the response back until the async store has saved its cookies, so a redirect hop sends them.
class AsyncCookieHandler extends CookieHandler {
	#queue: (() => void)[] | undefined;
	#done = false;
	#downstream: Dispatcher.DispatchController | undefined;

	// The controller the downstream handler sees: it remembers its own pause(), so the replay does not undo it.
	#wrap(
		controller: Dispatcher.DispatchController,
	): Dispatcher.DispatchController {
		this.#downstream ??= {
			paused: false,
			get aborted() {
				return controller.aborted;
			},
			get reason() {
				return controller.reason;
			},
			get rawHeaders() {
				return controller.rawHeaders;
			},
			get rawTrailers() {
				return controller.rawTrailers;
			},
			abort: controller.abort.bind(controller),
			pause() {
				(this as { paused: boolean }).paused = true;
				controller.pause();
			},
			resume() {
				(this as { paused: boolean }).paused = false;
				controller.resume();
			},
		} as Dispatcher.DispatchController;
		return this.#downstream;
	}

	#run(event: () => void): void {
		if (this.#queue) {
			this.#queue.push(event);
		} else if (!this.#done) {
			event();
		}
	}

	onResponseStart(
		controller: Dispatcher.DispatchController,
		statusCode: number,
		headers: IncomingHttpHeaders,
		statusMessage?: string,
	): void {
		this.#run(() => {
			const downstream = this.#wrap(controller);
			const queue: (() => void)[] = [];
			this.#queue = queue;
			controller.pause();

			Promise.all(
				toList(headers["set-cookie"]).map((setCookie) =>
					this.jar.setCookie(setCookie, this.requestUrl, {
						ignoreError: true,
					}),
				),
			)
				.then(() => {
					this.#queue = undefined;
					this.#run(() =>
						this.handler.onResponseStart?.(
							downstream,
							statusCode,
							headers,
							statusMessage,
						),
					);

					for (const event of queue) {
						this.#run(event);
					}

					if (!this.#queue && !this.#done && !downstream.paused) {
						controller.resume();
					}
				})
				.catch((error: Error) => {
					controller.abort(error);

					// abort() does nothing once the request has ended (HEAD), so report the error here.
					if (!this.#done) {
						this.onResponseError(controller, error);
					}
				});
		});
	}

	onResponseData(
		controller: Dispatcher.DispatchController,
		chunk: Buffer,
	): void {
		this.#run(() => super.onResponseData(this.#wrap(controller), chunk));
	}

	onResponseEnd(
		controller: Dispatcher.DispatchController,
		trailers: IncomingHttpHeaders,
	): void {
		this.#run(() => {
			this.#done = true;
			super.onResponseEnd(this.#wrap(controller), trailers);
		});
	}

	onResponseError(
		controller: Dispatcher.DispatchController,
		error: Error,
	): void {
		this.#done = true;
		super.onResponseError(this.#wrap(controller), error);
	}
}

// No controller exists before the dispatch; `aborted` stops an outer RetryHandler from retrying a caller abort.
function reportError(
	handler: Dispatcher.DispatchHandler,
	error: Error,
	aborted: boolean,
): void {
	handler.onResponseError?.(
		{
			aborted,
			paused: false,
			reason: aborted ? error : null,
			abort() {},
			pause() {},
			resume() {},
		},
		error,
	);
}

export function cookie(
	options: CookieOptions,
): Dispatcher.DispatcherComposeInterceptor {
	const jar = validateCookieOptions(options);

	return (dispatch) =>
		function interceptCookie(dispatchOptions, handler) {
			const requestUrl = new URL(
				`${new URL(String(dispatchOptions.origin)).origin}${dispatchOptions.path}`,
			).toString();

			const addCookieHeader = withCookieHeader(dispatchOptions.headers);
			const send = (jarCookies: Cookie[], cookieHandler: CookieHandler) => {
				const headers = addCookieHeader(jarCookies);

				return dispatch(
					headers === dispatchOptions.headers
						? dispatchOptions
						: { ...dispatchOptions, headers },
					cookieHandler,
				);
			};

			if (jar.store.synchronous) {
				return send(
					jar.getCookiesSync(requestUrl),
					new CookieHandler(jar, requestUrl, handler),
				);
			}

			// request() passes its signal in the options; after the dispatch undici handles the abort itself.
			const { signal: requested } =
				dispatchOptions as Dispatcher.RequestOptions;
			const signal = requested instanceof AbortSignal ? requested : undefined;
			const onAbort = () => reportError(handler, signal?.reason, true);

			if (signal?.aborted) {
				onAbort();
				return true;
			}

			signal?.addEventListener("abort", onAbort, { once: true });

			jar
				.getCookies(requestUrl)
				.then((jarCookies) => {
					signal?.removeEventListener("abort", onAbort);

					if (!signal?.aborted) {
						send(jarCookies, new AsyncCookieHandler(jar, requestUrl, handler));
					}
				})
				.catch((error: Error) => {
					signal?.removeEventListener("abort", onAbort);

					if (!signal?.aborted) {
						reportError(handler, error, false);
					}
				});

			return true;
		};
}

export namespace CookieAgent {
	export interface Options extends Agent.Options {
		cookies?: Partial<CookieOptions> | undefined;
	}
}

export class CookieAgent extends Agent {
	constructor({ cookies, ...agentOptions }: CookieAgent.Options = {}) {
		super(agentOptions);

		// biome-ignore lint/correctness/noConstructorReturn: same API as http-cookie-agent; compose() returns a Proxy of this agent.
		return this.compose(
			cookie({ jar: cookies?.jar ?? new CookieJar() }),
		) as this;
	}
}
