// Soporte: tus tickets con el equipo (en la ventana del terminal). Se piden con tu cuenta (la que confirmó QvaPay). Las
// respuestas del equipo llegan al buzón; su botón abre el ticket aquí
;(() => {
	const ICON = `<svg class="sup-ico" viewBox="0 0 120 80" width="120" height="80" aria-hidden="true"><path d="M8 52h18M94 52h18" stroke="currentColor" stroke-width="2" stroke-dasharray="5 5" opacity=".5"/><rect x="28" y="22" width="62" height="40" rx="9" fill="var(--accent-bg)" stroke="var(--accent)" stroke-width="2.5"/><path d="M40 35h26M40 43h38M40 51h20" stroke="var(--accent)" stroke-width="3.5" stroke-linecap="round"/><rect x="80" y="10" width="20" height="20" rx="6" fill="var(--accent)"/><path d="M90 15v10M85 20h10" stroke="var(--bg, #000)" stroke-width="2.6" stroke-linecap="round"/></svg>`
	const BADGE = { open: ['warn', 'sup.stOpen'], answered: ['ok', 'sup.stAnswered'], closed: ['neutral', 'sup.stClosed'] }
	const badge = (s) => `<span class="badge ${BADGE[s]?.[0] ?? 'neutral'}">${tl(BADGE[s]?.[1] ?? 'sup.stClosed')}</span>`
	const when = (ms) => inCuba(ms).toLocaleString(TPI18N.locale, { timeZone: 'UTC', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
	const body = () => $('modalBody').querySelector('.sup')
	const call = (path, data = {}) => proFetch(path, { print: pro.print, ...data })
	let busy = false
	const IMG_MAX = 3
	const CLIP = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M21 11.5 12.6 20a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.5 8.5a1.7 1.7 0 0 1-2.4-2.4l7.8-7.8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
	// Las imágenes elegidas para el mensaje que se está escribiendo (ya reducidas, como data URL)
	let picks = []
	// Las imágenes ya cargadas (id → URL del blob), para no pedirlas otra vez
	const loaded = new Map()

	const toDataUrl = (blob) =>
		new Promise((ok, fail) => {
			const r = new FileReader()
			r.onload = () => ok(r.result)
			r.onerror = () => fail(r.error)
			r.readAsDataURL(blob)
		})

	// El selector de imágenes y sus miniaturas (en el formulario nuevo y en la respuesta)
	const attachUi = () =>
		`<div class="sup-attach"><input type="file" id="supFile" accept="image/*" multiple hidden><button type="button" class="btn sup-clip" data-sup-pick title="${tl('sup.attach')}" aria-label="${tl('sup.attach')}">${CLIP}<span>${tl('sup.attach')}</span></button><div class="sup-picks" id="supPicks"></div></div>`
	function paintPicks() {
		const box = $('supPicks')
		if (!box) return
		box.innerHTML = picks.map((p, i) => `<span class="sup-pick"><img src="${p}" alt=""><button type="button" data-sup-unpick="${i}" aria-label="${tl('sup.removeImg')}">✕</button></span>`).join('')
		const pick = body().querySelector('[data-sup-pick]')
		if (pick) pick.disabled = picks.length >= IMG_MAX
	}
	function wireAttach() {
		const input = $('supFile')
		if (!input) return
		body().querySelector('[data-sup-pick]').onclick = () => input.click()
		input.onchange = async () => {
			const files = [...input.files].filter((f) => f.type.startsWith('image/'))
			input.value = ''
			if (picks.length + files.length > IMG_MAX) toast(tl('sup.maxImgs', { n: IMG_MAX }), true)
			for (const f of files.slice(0, IMG_MAX - picks.length)) {
				try {
					picks.push(await toDataUrl(await shrinkImage(f, { px: 1600, gif: false })))
				} catch {
					toast(tl('broker.imagePrepFail'), true)
				}
			}
			paintPicks()
		}
		$('supPicks').onclick = (e) => {
			const b = e.target.closest('[data-sup-unpick]')
			if (!b) return
			picks.splice(Number(b.dataset.supUnpick), 1)
			paintPicks()
		}
		paintPicks()
	}

	// Las imágenes de los mensajes: se piden con tu cuenta y se enseñan como blob
	async function fillImages() {
		for (const img of body().querySelectorAll('img[data-sup-img]')) {
			const id = img.dataset.supImg
			try {
				let url = loaded.get(id)
				if (!url) {
					const r = await fetch('/pro/support/img', { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ print: pro.print, id }) })
					if (!r.ok) throw new Error()
					url = URL.createObjectURL(await r.blob())
					loaded.set(id, url)
				}
				img.src = url
				img.closest('a').href = url
			} catch {
				img.closest('a')?.classList.add('broken')
			}
		}
	}

	function shell(inner) {
		openModal(`<div class="stack sup">${inner}</div>`)
	}
	const head = (actions = '') =>
		`<div class="sup-head"><div><h3>${tl('sup.title')}</h3><p class="muted small">${tl('sup.sub')}</p></div>${actions}</div>`

	async function open(id) {
		if (!bk.acct.connected) return showConnect()
		if (id) return openTicket(id)
		shell(`${head()}<p class="muted small">${tl('sup.loading')}</p>`)
		try {
			const d = await call('/pro/support')
			list(d.tickets ?? [])
		} catch (e) {
			shell(`${head()}<p class="notice">${esc(e.message)}</p>`)
		}
	}

	function list(tickets) {
		const newBtn = `<button class="btn primary" data-sup-new>${tl('sup.create')}</button>`
		const rows = tickets
			.map(
				(t) =>
					`<button class="sup-row" data-sup-open="${t.id}"><span class="sup-row-main"><b>${t.unread ? '<i class="sup-dot" aria-hidden="true"></i>' : ''}${esc(t.subject)}</b><span class="muted small">#${t.id} · ${when(t.updatedAt)}</span></span>${badge(t.status)}</button>`,
			)
			.join('')
		shell(
			`${head(tickets.length ? newBtn : '')}${
				tickets.length
					? `<div class="sup-list">${rows}</div>`
					: `<div class="sup-empty">${ICON}<b>${tl('sup.emptyTitle')}</b><span class="muted">${tl('sup.emptySub')}</span>${newBtn}</div>`
			}`,
		)
		wire()
	}

	function form() {
		picks = []
		shell(`${head()}<form class="stack sup-form" novalidate>
			<label class="field"><span>${tl('sup.subject')}</span><input class="input" id="supSubject" maxlength="80" required placeholder="${tl('sup.subjectPh')}"></label>
			<label class="field"><span>${tl('sup.message')}</span><textarea class="input" id="supBody" maxlength="2000" rows="6" required placeholder="${tl('sup.messagePh')}"></textarea></label>
			${attachUi()}
			<div class="row-btns"><button type="button" class="btn" data-sup-back>${tl('sup.back')}</button><button class="btn primary" type="submit">${tl('sup.send')}</button></div>
		</form>`)
		wire()
		wireAttach()
		$('supSubject').focus()
		body().querySelector('form').addEventListener('submit', async (e) => {
			e.preventDefault()
			const subject = $('supSubject').value.trim()
			const text = $('supBody').value.trim()
			if (!subject) return $('supSubject').focus()
			if (!text && !picks.length) return $('supBody').focus()
			await send(e.submitter, () => call('/pro/support/new', { subject, body: text, images: picks }), (d) => {
				toast(tl('sup.sent'))
				thread(d.ticket)
			})
		})
	}

	async function openTicket(id) {
		shell(`${head()}<p class="muted small">${tl('sup.loading')}</p>`)
		try {
			thread((await call('/pro/support/get', { id })).ticket)
		} catch (e) {
			shell(`${head()}<p class="notice">${esc(e.message)}</p><div><button class="btn" data-sup-back>${tl('sup.back')}</button></div>`)
			wire()
		}
	}

	function thread(t) {
		picks = []
		const msgs = t.messages
			.map((m) => `<div class="sup-msg${m.team ? ' team' : ''}"><span class="muted small">${m.team ? tl('sup.team') : tl('sup.you')} · ${when(m.at)}</span>${m.body ? `<p>${esc(m.body)}</p>` : ''}${m.images?.length ? `<div class="sup-imgs">${m.images.map((id) => `<a href="#" target="_blank" rel="noopener"><img data-sup-img="${id}" alt="${tl('sup.image')}"></a>`).join('')}</div>` : ''}</div>`)
			.join('')
		const closeBtn = t.status === 'closed' ? '' : `<button type="button" class="btn" data-sup-close="${t.id}">${tl('sup.close')}</button>`
		shell(`<div class="sup-head"><div><button class="sup-crumb" data-sup-back>← ${tl('sup.title')}</button><h3>${esc(t.subject)}</h3><p class="muted small">#${t.id} · ${when(t.createdAt)} ${badge(t.status)}</p></div></div>
			<div class="sup-thread">${msgs}</div>
			<form class="stack sup-form" novalidate>
				<textarea class="input" id="supReply" maxlength="2000" rows="3" placeholder="${tl(t.status === 'closed' ? 'sup.replyClosedPh' : 'sup.replyPh')}"></textarea>
				${attachUi()}
				<div class="row-btns">${closeBtn}<button class="btn primary" type="submit">${tl('sup.send')}</button></div>
			</form>`)
		wire()
		wireAttach()
		const th = body().querySelector('.sup-thread')
		th.scrollTop = th.scrollHeight
		fillImages().then(() => (th.scrollTop = th.scrollHeight))
		body().querySelector('form').addEventListener('submit', async (e) => {
			e.preventDefault()
			const text = $('supReply').value.trim()
			if (!text && !picks.length) return $('supReply').focus()
			await send(e.submitter, () => call('/pro/support/reply', { id: t.id, body: text, images: picks }), (d) => thread(d.ticket))
		})
	}

	async function send(btn, fn, done) {
		if (busy) return
		busy = true
		if (btn) btn.disabled = true
		try {
			done(await fn())
		} catch (e) {
			toast(e.message, true)
		} finally {
			busy = false
			if (btn?.isConnected) btn.disabled = false
		}
	}

	function wire() {
		const root = body()
		root.querySelectorAll('[data-sup-new]').forEach((b) => (b.onclick = form))
		root.querySelectorAll('[data-sup-back]').forEach((b) => (b.onclick = () => open()))
		root.querySelectorAll('[data-sup-open]').forEach((b) => (b.onclick = () => openTicket(Number(b.dataset.supOpen))))
		root.querySelectorAll('[data-sup-close]').forEach(
			(b) =>
				(b.onclick = () =>
					send(b, () => call('/pro/support/close', { id: Number(b.dataset.supClose) }), (d) => {
						toast(tl('sup.closed'))
						thread(d.ticket)
					})),
		)
	}

	// El enlace del menú de ayuda (también en «Más», en el móvil)
	document.addEventListener('click', (e) => {
		const a = e.target.closest('[data-support]')
		if (!a) return
		e.preventDefault()
		a.closest('details')?.removeAttribute('open')
		open()
	})
	window.TPSupport = { open }
})()
