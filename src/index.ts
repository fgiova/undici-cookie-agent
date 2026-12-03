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

// undici accepts headers as an object, a flat [name, value, ...] array or an iterable of [name, value] pairs
// (an array of tuples included, told apart by its first item, as undici does). The output is a flat array,
// so repeated headers pass through unchanged.
function splitHeaders(input: Dispatcher.DispatchOptions["headers"]): {
	cookies: string[];
	headers: string[];
} {
	const cookies: string[] = [];
	const headers: string[] = [];

	const add = (name: unknown, value: unknown) => {
		const isCookie = String(name).toLowerCase() === "cookie";

		for (const item of Array.isArray(value) ? value : [value]) {
			if (typeof item !== "string" && typeof item !== "number") {
				continue;
			}

			if (isCookie) {
				cookies.push(String(item));
			} else {
				headers.push(String(name), String(item));
			}
		}
	};

	if (Array.isArray(input) && !Array.isArray(input[0])) {
		if (input.length % 2 !== 0) {
			throw new TypeError("headers array must be even");
		}

		for (let i = 0; i < input.length; i += 2) {
			add(input[i], input[i + 1]);
		}
	} else if (input) {
		const entries =
			Symbol.iterator in input
				? (input as Iterable<[unknown, unknown]>)
				: Object.entries(input);

		for (const [name, value] of entries) {
			add(name, value);
		}
	}

	return { cookies, headers };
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

			const { cookies, headers } = splitHeaders(dispatchOptions.headers);
			const cookieHeader = createCookieHeaderValue(jar, cookies, requestUrl);

			if (cookieHeader !== "") {
				headers.push("cookie", cookieHeader);
			}

			return dispatch(
				{ ...dispatchOptions, headers },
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
