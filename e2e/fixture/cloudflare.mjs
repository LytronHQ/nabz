// A fake of Cloudflare's custom hostnames API (#765), enough for the web to add,
// read, recheck and remove a domain, and of DNS over HTTPS for the TXT record.
// POST /cloudflare/test/txt?name=X&value=Y and .../test/activate?hostname=X stand
// in for the customer creating their TXT and CNAME records.
const hostnames = new Map(); // id -> hostname record
let next = 1;
const txt = new Map(); // name -> value

function reply(res, status, result, code) {
	res.writeHead(status, { 'content-type': 'application/json' });
	res.end(JSON.stringify({ success: !code, result, errors: code ? [{ code }] : [] }));
}

export async function handleCloudflare(req, res, url) {
	const find = (name) => [...hostnames.values()].find((h) => h.hostname === name);
	const name = url.searchParams.get('name');
	if (url.pathname === '/cloudflare/test/txt') {
		txt.set(name, url.searchParams.get('value'));
		return reply(res, 200, null);
	}
	if (url.pathname === '/cloudflare/dns-query') {
		const value = txt.get(name);
		res.writeHead(200, { 'content-type': 'application/dns-json' });
		const answer = value ? [{ name, type: 16, data: `"${value}"` }] : undefined;
		return res.end(JSON.stringify({ Status: value ? 0 : 3, Answer: answer }));
	}
	if (url.pathname === '/cloudflare/test/activate') {
		const h = find(url.searchParams.get('hostname'));
		if (!h) return reply(res, 404, null, 1436);
		h.status = h.ssl.status = 'active';
		return reply(res, 200, h);
	}
	const m = url.pathname.match(
		/^\/cloudflare\/client\/v4\/zones\/e2e-zone\/custom_hostnames(?:\/(\w+))?$/
	);
	if (!m) return reply(res, 404, null, 7003);
	if (req.headers.authorization !== 'Bearer cf_e2e') return reply(res, 403, null, 10000);
	const id = m[1];
	if (!id && req.method === 'POST') {
		const chunks = [];
		for await (const c of req) chunks.push(c);
		const { hostname } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
		if (find(hostname)) return reply(res, 409, null, 1406);
		const h = {
			id: `ch${next++}`,
			hostname,
			status: 'pending',
			ssl: { status: 'pending_validation' }
		};
		hostnames.set(h.id, h);
		return reply(res, 201, h);
	}
	if (!id) {
		const h = find(url.searchParams.get('hostname'));
		return reply(res, 200, h ? [h] : []);
	}
	const h = hostnames.get(id);
	if (!h) return reply(res, 404, null, 1436);
	if (req.method === 'DELETE') hostnames.delete(id);
	return reply(res, 200, h);
}
