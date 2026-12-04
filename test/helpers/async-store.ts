import {
	type Callback,
	type Cookie,
	type ErrorCallback,
	MemoryCookieStore,
	type Nullable,
} from "tough-cookie";

export type DelayedAsyncCookieStoreOptions = {
	delay?: number;
	failFindCookies?: Error;
	failPutCookie?: Error;
};

/**
 * MemoryCookieStore that reports itself as asynchronous and answers every
 * lookup and write after a timer, so the jar's *Sync methods throw and the
 * code under test must await the store. updateCookie is inherited: it
 * delegates to putCookie, so updates are delayed (and can fail) too.
 */
export class DelayedAsyncCookieStore extends MemoryCookieStore {
	override synchronous = false;
	delay: number;
	failFindCookies: Error | undefined;
	failPutCookie: Error | undefined;
	/** Settles once the first putCookie has been called. */
	putStarted: Promise<void>;
	/** Settles once the first putCookie has finished (stored or failed). */
	putFinished: Promise<void>;
	#markPutStarted: () => void = () => {};
	#markPutFinished: () => void = () => {};

	constructor(options: DelayedAsyncCookieStoreOptions = {}) {
		super();
		this.delay = options.delay ?? 10;
		this.failFindCookies = options.failFindCookies;
		this.failPutCookie = options.failPutCookie;
		this.putStarted = new Promise((resolve) => {
			this.#markPutStarted = resolve;
		});
		this.putFinished = new Promise((resolve) => {
			this.#markPutFinished = resolve;
		});
	}

	#later<T>(failure: Error | undefined, run: () => Promise<T>): Promise<T> {
		return new Promise((resolve) => setTimeout(resolve, this.delay)).then(
			() => {
				if (failure) throw failure;
				return run();
			},
		);
	}

	override findCookie(
		domain: Nullable<string>,
		path: Nullable<string>,
		key: Nullable<string>,
	): Promise<Cookie | undefined>;
	override findCookie(
		domain: Nullable<string>,
		path: Nullable<string>,
		key: Nullable<string>,
		callback: Callback<Cookie | undefined>,
	): void;
	override findCookie(
		domain: Nullable<string>,
		path: Nullable<string>,
		key: Nullable<string>,
		callback?: Callback<Cookie | undefined>,
	): unknown {
		const result = this.#later(undefined, () =>
			super.findCookie(domain, path, key),
		);
		if (!callback) return result;
		result.then(
			(cookie) => callback(null, cookie),
			(error: Error) => callback(error),
		);
	}

	override findCookies(
		domain: string,
		path: string,
		allowSpecialUseDomain?: boolean,
	): Promise<Cookie[]>;
	override findCookies(
		domain: string,
		path: string,
		allowSpecialUseDomain?: boolean,
		callback?: Callback<Cookie[]>,
	): void;
	override findCookies(
		domain: string,
		path: string,
		allowSpecialUseDomain?: boolean,
		callback?: Callback<Cookie[]>,
	): unknown {
		const result = this.#later(this.failFindCookies, () =>
			super.findCookies(domain, path, allowSpecialUseDomain),
		);
		if (!callback) return result;
		result.then(
			(cookies) => callback(null, cookies),
			(error: Error) => callback(error),
		);
	}

	override putCookie(cookie: Cookie): Promise<void>;
	override putCookie(cookie: Cookie, callback: ErrorCallback): void;
	override putCookie(cookie: Cookie, callback?: ErrorCallback): unknown {
		this.#markPutStarted();
		const result = this.#later(this.failPutCookie, () =>
			super.putCookie(cookie),
		);
		result.then(this.#markPutFinished, this.#markPutFinished);
		if (!callback) return result;
		result.then(
			() => callback(null),
			(error: Error) => callback(error),
		);
	}
}
