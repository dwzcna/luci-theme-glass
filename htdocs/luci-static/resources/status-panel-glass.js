'use strict';
'require baseclass';
'require fs';
'require network';
'require rpc';

const callAccess = rpc.declare({
	object: 'session',
	method: 'access',
	params: [ 'scope', 'object', 'function' ],
	expect: { access: false }
});

const radioMetricIcons = {
	clients: 'M10.5 5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0zM3 13.5v-1a5 5 0 0 1 10 0v1',
	upload: 'M8 11V2.5M4.5 6 8 2.5 11.5 6M3 13.5h10',
	download: 'M8 2.5V11M4.5 7.5 8 11l3.5-3.5M3 13.5h10'
};

function formatMemory(bytes) {
	const units = [ 'B', 'KB', 'MB', 'GB', 'TB' ];
	const index = Math.min(units.length - 1, Math.max(0, Math.floor(Math.log2(bytes || 1) / 10)));
	return (bytes / Math.pow(1024, index)).toLocaleString(undefined, {
		minimumSignificantDigits: 3, maximumSignificantDigits: 3
	}) + ' ' + units[index];
}

function section(title, className, children) {
	return E('section', { class: 'glass-status-card ' + className }, [
		E('h3', {}, [ title ]), ...children
	]);
}

function placeholder(text) {
	return E('p', { class: 'glass-status-muted' }, [ text ]);
}

function singleLine(tag, text) {
	return E(tag, { class: 'glass-status-ellipsis', title: text }, [ text ]);
}

// List cards have a fixed height, but their rows vary with font and button size.
class StatusList {
	constructor(id) {
		this.expanded = false;
		this.rows = E('ul', { id });
		this.note = placeholder(_('Loading…'));
		this.toggle = E('button', { type: 'button', class: 'glass-status-more',
			'aria-controls': id, 'aria-expanded': 'false', click: () => {
				this.expanded = !this.expanded;
				this.fit();
			} });
		this.toggle.hidden = true;
		this.node = E('div', { class: 'glass-status-list' }, [ this.note, this.rows, this.toggle ]);
		new ResizeObserver(() => this.fit()).observe(this.node);
	}

	setRows(rows, note = '') {
		this.rows.replaceChildren(...rows);
		this.note.textContent = note;
		this.note.hidden = !note;
		this.fit();
	}

	fit() {
		if (!this.node.clientHeight)
			return;

		const rows = Array.from(this.rows.children);
		for (const row of rows)
			row.hidden = false;

		// Measure relative to the unscrolled list, including when it is expanded.
		const last = this.rows.lastElementChild;
		const availableBottom = this.node.getBoundingClientRect().bottom + 0.5;
		const overflow = last && last.getBoundingClientRect().bottom + this.rows.scrollTop > availableBottom;
		if (!overflow)
			this.expanded = false;

		this.toggle.hidden = !overflow;
		this.toggle.setAttribute('aria-expanded', String(this.expanded));
		this.node.classList.toggle('is-expanded', this.expanded);
		this.rows.tabIndex = this.expanded ? 0 : -1;
		if (!overflow)
			return;

		this.toggle.textContent = _('Show less');
		if (this.expanded)
			return;

		this.rows.scrollTop = 0;
		const limit = this.rows.getBoundingClientRect().bottom + 0.5;
		const firstHidden = rows.findIndex(row => row.getBoundingClientRect().bottom > limit);
		if (firstHidden >= 0) {
			this.toggle.textContent = _('... %d more').format(rows.length - firstHidden);
			for (const row of rows.slice(firstHidden))
				row.hidden = true;
		}
	}
}

function svg(name, attrs) {
	const node = document.createElementNS('http://www.w3.org/2000/svg', name);
	for (const key of Object.keys(attrs))
		node.setAttribute(key, attrs[key]);
	return node;
}

function radioTraffic(groups) {
	if (groups.some(({ peers }) => peers === null))
		return null;

	const clients = new Map();
	for (const { peers } of groups) {
		for (const peer of peers) {
			const mac = peer.mac.toLowerCase();
			const counters = clients.get(mac) ?? {};
			// iwinfo reports RX and TX from the AP's perspective.
			for (const direction of [ 'rx', 'tx' ]) {
				const bytes = peer[direction]?.bytes;
				if (Number.isFinite(bytes) && bytes >= 0)
					counters[direction] = Math.max(counters[direction] ?? 0, bytes);
			}
			clients.set(mac, counters);
		}
	}

	const total = direction => {
		const values = Array.from(clients.values(), counters => counters[direction]);
		return values.every(Number.isFinite) ? values.reduce((sum, bytes) => sum + bytes, 0) : null;
	};
	return { count: clients.size, upload: total('rx'), download: total('tx') };
}

function formatTrafficBytes(bytes) {
	if (bytes === null)
		return '—';

	const units = [ 'B', 'kB', 'MB', 'GB', 'TB', 'PB' ];
	let unit = 0;
	while (bytes >= 1000 && unit < units.length - 1) {
		bytes /= 1000;
		unit++;
	}
	return bytes.toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' ' + units[unit];
}

function radioMetric(icon, value, label) {
	const graphic = svg('svg', { viewBox: '0 0 16 16', 'aria-hidden': 'true' });
	graphic.append(svg('path', { d: radioMetricIcons[icon], fill: 'none', stroke: 'currentColor',
		'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
	return E('span', { class: 'glass-status-radio-metric', role: 'img', 'aria-label': label, title: label }, [
		graphic, E('span', { class: 'glass-status-ellipsis' }, [ value ])
	]);
}

function cpuCounters(text) {
	const line = (text || '').match(/^cpu[ \t]+(.*)$/m);
	if (!line)
		return null;

	const fields = line[1].trim().split(/\s+/).slice(0, 8).map(Number);
	if (fields.length < 4 || fields.some(n => !Number.isFinite(n) || n < 0))
		return null;

	return {
		total: fields.reduce((total, n) => total + n, 0),
		idle: fields[3] + (fields[4] || 0)
	};
}

return baseclass.extend({
	setup(status) {
		this.status = status;
		this.pending = new Set();
		this.down = E('span', { class: 'glass-status-down' });
		this.up = E('span', { class: 'glass-status-up' });
		this.trafficDetail = placeholder('');
		this.downLine = svg('path', { class: 'glass-status-down' });
		this.upLine = svg('path', { class: 'glass-status-up' });
		const graph = svg('svg', { class: 'glass-status-graph', viewBox: '0 0 300 72',
			preserveAspectRatio: 'none', 'aria-hidden': 'true' });
		graph.append(svg('path', { class: 'glass-status-gridline', d: 'M0 6H300 M0 36H300 M0 66H300' }),
			this.downLine, this.upLine);

		this.cpu = E('strong', { class: 'glass-status-value' });
		this.load = placeholder('');
		this.memory = E('strong', { class: 'glass-status-value' });
		this.memoryDetail = placeholder('');
		this.memoryBar = E('progress', { max: '100', 'aria-label': _('Available memory') });
		this.wan = new StatusList('glass-wan-addresses');
		this.wifi = new StatusList('glass-wifi-radios');
		this.stations = new StatusList('glass-associated-stations');
		this.feedback = E('p', { class: 'glass-status-feedback', role: 'status' });
		const close = E('button', { type: 'button', class: 'glass-status-close',
			'aria-label': _('Close'), autofocus: '', click: () => this.dialog.close() }, [ '×' ]);

		this.dialog = E('dialog', { id: 'glass-status-panel', 'aria-labelledby': 'glass-status-title' }, [
			E('div', { class: 'glass-status-heading' }, [
				E('div', {}, [
					E('h2', { id: 'glass-status-title' }, [ _('System status') ]),
					placeholder(_('Live router overview'))
				]),
				close
			]),
			E('div', { class: 'glass-status-grid' }, [
				section(_('WAN throughput'), 'glass-status-wide', [
					E('div', { class: 'glass-status-rates' }, [ this.down, this.up ]),
					graph, this.trafficDetail
				]),
				section(_('CPU usage'), '', [ this.cpu, this.load ]),
				section(_('Available memory'), '', [ this.memory, this.memoryDetail, this.memoryBar ]),
				section(_('WAN IP addresses'), 'glass-status-wide', [ this.wan.node ]),
				section(_('Wi-Fi status'), 'glass-status-wide', [ this.wifi.node ]),
				section(_('Associated stations'), 'glass-status-wide', [ this.stations.node, this.feedback ])
			])
		]);

		/* Only close when the pointer starts and ends on the backdrop. */
		this.dialog.addEventListener('pointerdown', ev => { this.onBackdrop = ev.target === this.dialog; });
		this.dialog.addEventListener('click', ev => {
			if (this.onBackdrop && ev.target === this.dialog)
				this.dialog.close();
			this.onBackdrop = false;
		});
		this.dialog.addEventListener('close', () => {
			if (this.dialog.open)
				return;
			clearInterval(this.refreshTimer);
			this.previousCpu = null;
			this.cpuUsage = null;
			this.status.container.setAttribute('aria-expanded', 'false');
			this.status.container.focus();
		});
		document.body.append(this.dialog);
	},

	open() {
		if (this.dialog.open)
			return;

		clearInterval(this.refreshTimer);
		this.dialog.showModal();
		this.status.container.setAttribute('aria-expanded', 'true');
		this.updateSystem();
		this.updateTraffic();
		this.refreshNetwork();
		this.refreshTimer = setInterval(() => this.refreshNetwork(), 15000);
	},

	updateSystem() {
		if (!this.dialog.open)
			return;

		const info = this.status.systemInfo;
		const load = info && info.load;
		this.load.textContent = load?.length >= 3
			? _('Load average: %s').format(load.slice(0, 3).map(n => (n / 65536).toFixed(2)).join(' · '))
			: _('Load average unavailable');
		this.cpu.textContent = this.cpuUsage == null ? '—' : this.cpuUsage + '%';

		const memory = info?.memory;
		const total = memory?.total;
		const available = memory?.available ?? memory?.free;
		if (total > 0 && Number.isFinite(available)) {
			const pct = Math.min(100, Math.max(0, available / total * 100));
			this.memory.textContent = pct.toLocaleString(undefined, {
				minimumSignificantDigits: 3, maximumSignificantDigits: 3
			}) + '%';
			this.memoryDetail.textContent = '%s / %s'.format(formatMemory(available), formatMemory(total));
			this.memoryBar.value = pct;
			this.memoryBar.hidden = false;
		} else {
			this.memory.textContent = '—';
			this.memoryDetail.textContent = _('Memory information unavailable');
			this.memoryBar.hidden = true;
		}

		if (this.cpuLoading)
			return;
		this.cpuLoading = true;
		L.resolveDefault(fs.read('/proc/stat'), '').then(text => {
			if (!this.dialog.open)
				return;
			const counters = cpuCounters(text);
			const prev = this.previousCpu;
			this.previousCpu = counters;
			if (!counters) {
				this.cpuUsage = null;
				this.cpu.textContent = '—';
				return;
			}
			if (prev && counters.total > prev.total && counters.idle >= prev.idle) {
				const fraction = 1 - (counters.idle - prev.idle) / (counters.total - prev.total);
				this.cpuUsage = Math.round(Math.min(1, Math.max(0, fraction)) * 100);
				this.cpu.textContent = this.cpuUsage + '%';
			}
		}).finally(() => { this.cpuLoading = false; });
	},

	updateTraffic() {
		if (!this.dialog.open)
			return;

		const now = Date.now() / 1000;
		const samples = this.status.getTrafficHistory();
		const last = samples[samples.length - 1];
		const current = last && now - last[0] <= 15 ? last : null;
		this.down.textContent = '↓ ' + _('Download') + ': ' + (current ? this.status.formatSpeedFull(current[1]) : '—');
		this.up.textContent = '↑ ' + _('Upload') + ': ' + (current ? this.status.formatSpeedFull(current[2]) : '—');
		const device = this.status.netLabel || this.status.netDevice;
		this.trafficDetail.textContent = device
			? '%s · %s'.format(device, _('Last 5 minutes'))
			: _('WAN traffic data unavailable');
		const peak = samples.reduce((max, point) => Math.max(max, point[1], point[2]), 1);

		for (const [ index, line ] of [ [ 1, this.downLine ], [ 2, this.upLine ] ]) {
			let previous = null;
			const path = samples.map(point => {
				const x = (point[0] - now + 300).toFixed(2);
				const y = (66 - point[index] / peak * 60).toFixed(2);
				const command = previous == null || point[0] - previous > 15 ? 'M' : 'L';
				previous = point[0];
				return command + x + ' ' + y;
			}).join(' ');
			line.setAttribute('d', path);
		}
	},

	async refreshNetwork() {
		if (!this.dialog.open || this.networkLoading)
			return;

		this.networkLoading = true;
		try {
			const cache = Promise.resolve().then(() => network.flushCache());
			await Promise.all([ cache.then(() => this.refreshWan()).catch(() => {
				if (this.dialog.open)
					this.wan.setRows([], _('Network information unavailable'));
			}), cache.then(() => this.refreshWifi()).catch(() => {
				if (this.dialog.open) {
					this.wifi.setRows([], _('Wireless information unavailable'));
					this.stations.setRows([], _('Wireless information unavailable'));
				}
			}) ]);
		} finally {
			this.networkLoading = false;
		}
	},

	async refreshWan() {
		const [ ipv4, ipv6 ] = await Promise.all([ network.getWANNetworks(), network.getWAN6Networks() ]);
		const rows = [];
		for (const [ version, nets, read ] of [ [ 'IPv4', ipv4, 'getIPAddrs' ], [ 'IPv6', ipv6, 'getIP6Addrs' ] ]) {
			const netList = nets.length ? nets : [ await network.getNetwork(version === 'IPv4' ? 'wan' : 'wan6') ];
			const start = rows.length;
			for (const net of netList.filter(Boolean)) {
				for (const address of net[read]())
					rows.push(E('li', { class: 'glass-status-address' }, [
						E('strong', {}, [ version ]),
						singleLine('code', address.split('/')[0]),
						singleLine('small', net.getName())
					]));
			}
			if (rows.length === start)
				rows.push(E('li', { class: 'glass-status-address' }, [
					E('strong', {}, [ version ]), placeholder(_('No address'))
				]));
		}
		if (this.dialog.open)
			this.wan.setRows(rows);
	},

	async refreshWifi() {
		const [ radios, nets, hints, canRead ] = await Promise.all([
			network.getWifiDevices(), network.getWifiNetworks(),
			L.resolveDefault(network.getHostHints(), null),
			L.resolveDefault(callAccess('ubus', 'iwinfo', 'assoclist'), false)
		]);
		const active = nets.filter(net => net.getMode() === 'ap' && !net.isDisabled() && net.isUp());
		const groups = await Promise.all(active.map(async net => {
			if (!canRead)
				return { net, peers: null, canDisconnect: false };

			const [ peers, canDisconnect ] = await Promise.all([
				L.resolveDefault(net.getAssocList(), null),
				net.isClientDisconnectSupported()
					? L.resolveDefault(callAccess('ubus', 'hostapd.' + net.getIfname(), 'del_client'), false)
					: false
			]);
			const stations = peers?.filter(peer => typeof peer?.mac === 'string'
				&& /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(peer.mac));
			return { net, peers: stations ?? null, canDisconnect };
		}));
		if (!this.dialog.open)
			return;

		this.wifi.setRows(radios.map(radio => {
			const radioName = radio.getName();
			const networks = nets.filter(net => net.getWifiDeviceName() === radioName);
			const names = networks.map(net => net.getActiveSSID() || net.getSSID()).filter(Boolean);
			const isUp = radio.isUp();
			const radioGroups = groups.filter(({ net }) => net.getWifiDeviceName() === radioName);
			const traffic = radioTraffic(radioGroups);
			const metrics = [ traffic === null
				? radioMetric('clients', '—', _('Client count unavailable'))
				: radioMetric('clients', String(traffic.count), _('%d connected').format(traffic.count)) ];
			if (traffic?.count > 0) {
				const upload = formatTrafficBytes(traffic.upload);
				const download = formatTrafficBytes(traffic.download);
				metrics.push(radioMetric('upload', upload, _('Upload') + ': ' + upload),
					radioMetric('download', download, _('Download') + ': ' + download));
			}

			return E('li', { class: 'glass-status-radio' }, [
				E('div', { class: 'glass-status-radio-line' }, [
					E('div', { class: 'glass-status-radio-name' }, [
						E('span', { class: 'glass-status-dot' + (isUp ? ' is-up' : ''),
							role: 'img', 'aria-label': isUp ? _('Running') : _('Not running') }),
						singleLine('strong', radioName)
					]),
					E('small', { class: 'glass-status-radio-metrics' }, metrics)
				]),
				names.length ? singleLine('small', [...new Set(names)].join(', ')) : null
			]);
		}), radios.length ? '' : _('No wireless radios'));

		const focused = document.activeElement?.dataset.station;
		const rows = [];
		for (const { net, peers, canDisconnect } of groups) {
			for (const peer of peers || []) {
				const key = net.getIfname() + '/' + peer.mac;
				const name = hints?.getHostnameByMACAddr(peer.mac);
				const ssid = net.getActiveSSID() || net.getSSID() || net.getIfname();
				const close = canDisconnect ? E('button', { type: 'button',
					class: 'cbi-button cbi-button-remove', 'data-station': key,
					click: ev => this.disconnect(net, peer.mac, key, ev.currentTarget) }, [ _('Disconnect') ]) : null;
				if (close)
					close.disabled = this.pending.has(key);
				rows.push(E('li', { class: 'glass-status-station' }, [
					E('div', {}, [
						singleLine('strong', name || peer.mac),
						singleLine('small', [ name ? peer.mac : null, ssid,
							Number.isFinite(peer.signal) ? peer.signal + ' dBm' : null
						].filter(Boolean).join(' · '))
					]),
					close
				]));
			}
		}

		const unavailable = groups.some(({ peers }) => peers === null);
		this.stations.setRows(rows, unavailable ? _('Some station information is unavailable')
			: !rows.length ? _('No associated stations') : '');
		if (focused) {
			const buttons = this.stations.rows.querySelectorAll('li:not([hidden]) [data-station]');
			const button = Array.from(buttons).find(el => el.dataset.station === focused && !el.disabled);
			const fallback = this.stations.toggle.hidden ? this.dialog.querySelector('.glass-status-close') : this.stations.toggle;
			(button || fallback).focus({ preventScroll: true });
		}
	},

	async disconnect(net, mac, key, button) {
		if (this.pending.has(key) || !window.confirm(_('Disconnect wireless station %s?').format(mac)))
			return;

		this.pending.add(key);
		button.disabled = true;
		this.feedback.textContent = _('Disconnecting %s…').format(mac);
		try {
			const result = await net.disconnectClient(mac, true, 1, 0);
			if (result !== 0)
				throw new Error('Disconnect failed');
			this.feedback.textContent = _('Disconnected %s').format(mac);
		} catch (e) {
			this.feedback.textContent = _('Could not disconnect %s').format(mac);
		} finally {
			this.pending.delete(key);
			const current = Array.from(this.stations.rows.querySelectorAll('[data-station]'))
				.find(el => el.dataset.station === key);
			if (current)
				current.disabled = false;
			this.refreshNetwork();
		}
	}
});
