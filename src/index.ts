import type { Duplex } from "node:stream";

import { CookieJar } from "tough-cookie";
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

	if (!jar.store?.synchronous) {
		throw new TypeError("an asynchronous cookie store is not supported.");
	}

	return jar;
}

type RequestHeaders = Dispatcher.DispatchOptions["headers"];

const isCookieName = (name: string) => name.toLowerCase() === "cookie";

// undici accepts headers as an object, a flat [name, value, ...] array or an iterable of [name, value] pairs
// (an array of tuples included, told apart by its first item). The result keeps the caller's shape, except
// an iterable, which may be readable only once: it becomes an object, repeated names merged into arrays.
function withCookieHeader(
	jar: CookieJar,
	input: RequestHeaders,
	requestUrl: string,
): RequestHeaders {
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
	const cookieHeader = createCookieHeaderValue(jar, passed, requestUrl);
	const iterable = !flat && input != null && Symbol.iterator in input;

	if (
		cookieHeader === "" &&
		!iterable &&
		!pairs.some(([name]) => isCookieName(name))
	) {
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
}

// RFC 6265 §5.4: send every matching jar cookie, most specific path first; a caller-passed cookie replaces
// every jar cookie with its name, whatever the path.
function createCookieHeaderValue(
	jar: CookieJar,
	passed: string[],
	requestUrl: string,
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

	const jarPairs = jar
		.getCookiesSync(requestUrl)
		.reduce<string[]>((pairs, cookie) => {
			if (!passedNames.has(cookie.key)) {
				pairs.push(cookie.cookieString());
			}

			return pairs;
		}, []);

	return [...jarPairs, ...passedPairs].join("; ");
}

class CookieHandler implements Dispatcher.DispatchHandler {
	readonly #jar: CookieJar;
	readonly #requestUrl: string;
	readonly #handler: Dispatcher.DispatchHandler;

	constructor(
		jar: CookieJar,
		requestUrl: string,
		handler: Dispatcher.DispatchHandler,
	) {
		this.#jar = jar;
		this.#requestUrl = requestUrl;
		this.#handler = handler;
	}

	onRequestStart(
		controller: Dispatcher.DispatchController,
		context: unknown,
	): void {
		this.#handler.onRequestStart?.(controller, context);
	}

	onRequestUpgrade(
		controller: Dispatcher.DispatchController,
		statusCode: number,
		headers: IncomingHttpHeaders,
		socket: Duplex,
	): void {
		this.#handler.onRequestUpgrade?.(controller, statusCode, headers, socket);
	}

	onResponseStart(
		controller: Dispatcher.DispatchController,
		statusCode: number,
		headers: IncomingHttpHeaders,
		statusMessage?: string,
	): void {
		for (const setCookie of [headers["set-cookie"] ?? []].flat()) {
			this.#jar.setCookieSync(String(setCookie), this.#requestUrl, {
				ignoreError: true,
			});
		}

		this.#handler.onResponseStart?.(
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
		this.#handler.onResponseData?.(controller, chunk);
	}

	onResponseEnd(
		controller: Dispatcher.DispatchController,
		trailers: IncomingHttpHeaders,
	): void {
		this.#handler.onResponseEnd?.(controller, trailers);
	}

	onResponseError(
		controller: Dispatcher.DispatchController,
		error: Error,
	): void {
		this.#handler.onResponseError?.(controller, error);
	}

	onResponseStarted(): void {
		this.#handler.onResponseStarted?.();
	}

	onBodySent(chunk: Buffer): void {
		this.#handler.onBodySent?.(chunk);
	}

	onRequestSent(): void {
		this.#handler.onRequestSent?.();
	}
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

			const headers = withCookieHeader(
				jar,
				dispatchOptions.headers,
				requestUrl,
			);

			return dispatch(
				headers === dispatchOptions.headers
					? dispatchOptions
					: { ...dispatchOptions, headers },
				new CookieHandler(jar, requestUrl, handler),
			);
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
