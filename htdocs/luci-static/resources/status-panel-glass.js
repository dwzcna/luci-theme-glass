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

const callProcessList = rpc.declare({
	object: 'luci',
	method: 'getProcessList',
	expect: { result: [] }
});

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

function svg(name, attrs) {
	const node = document.createElementNS('http://www.w3.org/2000/svg', name);
	for (const key of Object.keys(attrs))
		node.setAttribute(key, attrs[key]);
	return node;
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
		this.processes = E('div', {}, [ placeholder(_('Loading…')) ]);
		this.processFeedback = E('p', { class: 'glass-status-feedback', role: 'status' });
		this.wan = E('div', {}, [ placeholder(_('Loading…')) ]);
		this.wifi = E('div', {}, [ placeholder(_('Loading…')) ]);
		this.stations = E('div', {}, [ placeholder(_('Loading…')) ]);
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
				section(_('CPU'), '', [ this.cpu, this.load ]),
				section(_('Available memory'), '', [ this.memory, this.memoryDetail, this.memoryBar ]),
				section(_('Top 3 processes by CPU usage'), 'glass-status-wide', [ this.processes, this.processFeedback ]),
				section(_('WAN IP addresses'), '', [ this.wan ]),
				section(_('Wi-Fi status'), '', [ this.wifi ]),
				section(_('Associated stations'), 'glass-status-wide', [ this.stations, this.feedback ])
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

		this.refreshProcesses();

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

	refreshProcesses() {
		if (!this.dialog.open || this.processRequest)
			return this.processRequest;

		this.processRequest = Promise.all([
			callProcessList(),
			L.resolveDefault(callAccess('file', '/bin/kill', 'exec'), false),
			L.resolveDefault(callAccess('ubus', 'file', 'exec'), false)
		]).then(([ processes, canExecKill, canExecFile ]) => {
			if (!this.dialog.open)
				return;

			const focused = document.activeElement?.dataset.process;
			const rows = processes.filter(proc => Number.isSafeInteger(Number(proc.PID)) && Number(proc.PID) > 0)
				.sort((a, b) => (parseFloat(b['%CPU']) || 0) - (parseFloat(a['%CPU']) || 0) || a.PID - b.PID)
				.slice(0, 3).map(proc => {
					const pid = String(proc.PID);
					const button = canExecKill && canExecFile ? E('button', { type: 'button',
						class: 'cbi-button cbi-button-remove', 'data-process': pid,
						'aria-label': _('End process %s').format(pid),
						click: ev => this.terminateProcess(proc, ev.currentTarget) }, [ _('End') ]) : null;
					if (button)
						button.disabled = this.pending.has('process/' + pid);
					return E('li', { class: 'glass-status-process' }, [
						E('div', {}, [
							E('strong', {}, [ proc.COMMAND ]),
							placeholder(_('PID %s · CPU %s%%').format(pid, parseFloat(proc['%CPU']) || 0))
						]), button
					]);
				});
			this.processes.replaceChildren(rows.length ? E('ul', {}, rows) : placeholder(_('No running processes')));
			if (focused) {
				const button = Array.from(this.processes.querySelectorAll('[data-process]'))
					.find(el => el.dataset.process === focused && !el.disabled);
				(button || this.dialog.querySelector('.glass-status-close')).focus({ preventScroll: true });
			}
		}).catch(() => {
			if (this.dialog.open)
				this.processes.replaceChildren(placeholder(_('Process information unavailable')));
		}).finally(() => { this.processRequest = null; });
		return this.processRequest;
	},

	async terminateProcess(proc, button) {
		const pid = String(proc.PID);
		const key = 'process/' + pid;
		if (this.pending.has(key) || !window.confirm(_('End process %s (%s)?').format(pid, proc.COMMAND)))
			return;

		this.pending.add(key);
		button.disabled = true;
		this.processFeedback.textContent = _('Ending process %s…').format(pid);
		try {
			const result = await fs.exec('/bin/kill', [ '-15', pid ]);
			if (result.code !== 0)
				throw new Error('Terminate failed');
			this.processFeedback.textContent = _('Termination signal sent to process %s').format(pid);
		} catch (e) {
			this.processFeedback.textContent = _('Could not end process %s').format(pid);
		} finally {
			this.pending.delete(key);
			const current = Array.from(this.processes.querySelectorAll('[data-process]'))
				.find(el => el.dataset.process === pid);
			if (current)
				current.disabled = false;
			await this.processRequest;
			await this.refreshProcesses();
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
					this.wan.replaceChildren(placeholder(_('Network information unavailable')));
			}), cache.then(() => this.refreshWifi()).catch(() => {
				if (this.dialog.open) {
					this.wifi.replaceChildren(placeholder(_('Wireless information unavailable')));
					this.stations.replaceChildren(placeholder(_('Wireless information unavailable')));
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
			const addresses = [];
			for (const net of netList.filter(Boolean)) {
				for (const address of net[read]())
					addresses.push(E('li', {}, [
						E('code', {}, [ address.split('/')[0] ]),
						E('small', {}, [ net.getName() ])
					]));
			}
			rows.push(E('div', { class: 'glass-status-addresses' }, [
				E('strong', {}, [ version ]),
				addresses.length ? E('ul', {}, addresses) : placeholder(_('No address'))
			]));
		}
		if (this.dialog.open)
			this.wan.replaceChildren(...rows);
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

		this.wifi.replaceChildren(...(radios.length ? radios.map(radio => {
			const radioName = radio.getName();
			const networks = nets.filter(net => net.getWifiDeviceName() === radioName);
			const names = networks.map(net => net.getActiveSSID() || net.getSSID()).filter(Boolean);
			const isUp = radio.isUp();
			const radioGroups = groups.filter(({ net }) => net.getWifiDeviceName() === radioName);
			const count = radioGroups.some(({ peers }) => peers === null) ? null
				: new Set(radioGroups.flatMap(({ peers }) => peers.map(peer => peer.mac.toLowerCase()))).size;
			return E('div', { class: 'glass-status-radio' }, [
				E('span', { class: 'glass-status-dot' + (isUp ? ' is-up' : ''),
					role: 'img', 'aria-label': isUp ? _('Running') : _('Not running') }),
				E('div', { class: 'glass-status-radio-details' }, [
					E('strong', {}, [ radioName ]),
					names.length ? placeholder([...new Set(names)].join(', ')) : null
				]),
				E('small', { class: 'glass-status-radio-count' }, [
					count === null ? _('Client count unavailable') : _('%d connected').format(count)
				])
			]);
		}) : [ placeholder(_('No wireless radios')) ]));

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
						E('strong', {}, [ name || peer.mac ]),
						placeholder([ name ? peer.mac : null, ssid,
							Number.isFinite(peer.signal) ? peer.signal + ' dBm' : null
						].filter(Boolean).join(' · '))
					]),
					close
				]));
			}
		}

		const unavailable = groups.some(({ peers }) => peers === null);
		this.stations.replaceChildren(
			...(rows.length ? [ E('ul', { class: 'glass-status-stations' }, rows) ] : []),
			...(unavailable ? [ placeholder(_('Some station information is unavailable')) ]
				: !rows.length ? [ placeholder(_('No associated stations')) ] : [])
		);
		if (focused) {
			const buttons = this.stations.querySelectorAll('[data-station]');
			const button = Array.from(buttons).find(el => el.dataset.station === focused && !el.disabled);
			(button || this.dialog.querySelector('.glass-status-close')).focus({ preventScroll: true });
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
			const current = Array.from(this.stations.querySelectorAll('[data-station]'))
				.find(el => el.dataset.station === key);
			if (current)
				current.disabled = false;
			this.refreshNetwork();
		}
	}
});
