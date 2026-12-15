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
		for (const item of domainList) {
			const apex = String(item || '').replace(/^@/, '').trim().toLowerCase();
			if (!apex || !apex.includes('.')) continue;
			apexes.push(apex);
			hosts.add(apex);
			hosts.add(`www.${apex}`);
			hosts.add(`mail.${apex}`);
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
		const text = String(input || '');
		if (!text || !allowed?.apexes?.length) return text;

		return text.replace(/https?:\/\/[^\s"'<>)\\]+/gi, (url) => {
			let host = '';
			try {
				host = new URL(url).hostname.toLowerCase();
			} catch (e) {
				const matched = String(url).match(/^https?:\/\/([^/:]+)/i);
				host = matched ? matched[1].toLowerCase() : '';
			}
			if (this.isUnconfiguredApexSubdomain(host, allowed)) {
				return '';
			}
			return url;
		});
	}
}

export default  domainUtils
