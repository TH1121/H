const domainUtils = {
	toOssDomain(domain) {

		if (!domain) {
			return null
		}

		if (!domain.startsWith('http')) {
			return 'https://' + domain
		}

		if (domain.endsWith("/")) {
			domain = domain.slice(0, -1);
		}

		return domain
	},

	/**
	 * Public site origin for outbound links (open-track pixel, etc.).
	 * Prefer Worker custom domain so URLs stay absolute and stable.
	 */
	getPublicBaseUrl(c, customDomain) {
		const fromSetting = this.toOssDomain(customDomain);
		if (fromSetting) {
			return fromSetting;
		}

		try {
			const origin = new URL(c.req.url).origin;
			if (origin && origin !== 'null') {
				return origin.replace(/\/$/, '');
			}
		} catch (e) {
			// ignore invalid request url
		}

		return '';
	},

	isOpenTrackUrl(url) {
		if (!url) return false;
		return /(?:^|\/)api\/track\/open\//i.test(String(url));
	},

	hostnameOf(urlOrHost) {
		const raw = String(urlOrHost || '').trim();
		if (!raw) return '';
		try {
			const withProto = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
			return new URL(withProto).hostname.toLowerCase();
		} catch (e) {
			return '';
		}
	},

	/**
	 * Hosts allowed in outbound mail (worker / r2 / mail apex).
	 * Unconfigured subdomains of the same apex (e.g. amail.*) are treated as unsafe.
	 */
	buildAllowedMailHosts({ publicBaseUrl, r2Domain, customDomain, domainList = [], requestUrl } = {}) {
		const hosts = new Set();
		const add = (value) => {
			const host = this.hostnameOf(value);
			if (host) hosts.add(host);
		};

		add(publicBaseUrl);
		add(r2Domain);
		add(customDomain);
		if (requestUrl) {
			try {
				add(new URL(requestUrl).origin);
			} catch (e) {
				// ignore
			}
		}

		const apexes = [];
		const addApex = (apex) => {
			const value = String(apex || '').replace(/^@/, '').trim().toLowerCase();
			if (!value || !value.includes('.') || apexes.includes(value)) return;
			apexes.push(value);
			hosts.add(value);
			hosts.add(`www.${value}`);
			hosts.add(`mail.${value}`);
		};

		for (const item of domainList) {
			addApex(item);
		}

		// Fallback: derive apex from public/custom host when domainList is missing
		for (const candidate of [publicBaseUrl, customDomain, requestUrl]) {
			const host = this.hostnameOf(candidate);
			if (!host || host.endsWith('.workers.dev')) continue;
			const parts = host.split('.');
			if (parts.length >= 2) {
				addApex(parts.slice(-2).join('.'));
			}
		}

		return { hosts, apexes };
	},

	isUnconfiguredApexSubdomain(hostname, allowed) {
		const host = String(hostname || '').toLowerCase();
		if (!host || !allowed?.apexes?.length) return false;
		if (allowed.hosts.has(host)) return false;
		return allowed.apexes.some(apex => host === apex || host.endsWith(`.${apex}`));
	},

	/**
	 * Remove http(s) URLs whose host is an unconfigured subdomain of mail apex.
	 * Works on raw HTML/text so VML / plain-text / odd attributes are covered.
	 */
	stripUnsafeManagedUrls(input, allowed) {
		let text = String(input || '');
		if (!text) return text;

		// Hard-remove known-dead mail asset host that callers sometimes hardcode
		text = text
			.replace(/https?:\/\/amail\.[a-z0-9.-]+(?::\d+)?(?:\/[^\s"'<>)\\]*)?/gi, '')
			.replace(/\/\/amail\.[a-z0-9.-]+(?::\d+)?(?:\/[^\s"'<>)\\]*)?/gi, '');

		if (!allowed?.apexes?.length) return text;

		return text.replace(/https?:\/\/[^\s"'<>)\\]+/gi, (url) => {
			let host = '';
			try {
				host = new URL(url).hostname.toLowerCase();
			} catch (e) {
				const matched = String(url).match(/^https?:\/\/([^/:]+)/i);
				host = matched ? matched[1].toLowerCase() : '';
			}
			if (host.startsWith('amail.') || this.isUnconfiguredApexSubdomain(host, allowed)) {
				return '';
			}
			return url;
		});
	}
}

export default  domainUtils
