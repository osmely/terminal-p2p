// Apariencia guardada antes de pintar, para que no parpadee (archivo aparte: la CSP no permite scripts en línea).
// La apariencia (look): un tema de partida, los colores que cambiaste y las letras. Vive en este navegador
// y, con tu cuenta conectada, también en el servidor (app.js la sincroniza): la misma en todos tus dispositivos
;(() => {
	const root = document.documentElement
	const PRO = ['terminal', 'midnight', 'habana', 'ocean', 'amoled', 'sunset', 'coffee']
	const BASE = { dark: 'dark', light: 'light', terminal: 'dark', midnight: 'dark', habana: 'light', ocean: 'dark', amoled: 'dark', sunset: 'dark', coffee: 'dark' }
	// Los parámetros que se pueden cambiar (variables de style.css) y los fondos suaves que salen de ellos
	const VARS = ['bg', 'surface', 'surface-2', 'surface-3', 'line', 'text', 'text-2', 'muted', 'accent', 'bid', 'ask', 'warn']
	const SOFT = { bid: ['bid-bg', 12], ask: ['ask-bg', 12], accent: ['accent-bg', 14], warn: ['warn-bg', 13] }
	// Sin letras descargadas (la CSP solo deja las propias y no hay): pilas de letras del sistema
	const FONTS = {
		system: "'Inter', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
		rounded: "ui-rounded, 'SF Pro Rounded', 'Nunito', system-ui, sans-serif",
		// Estrecha: la condensada de cada sistema (iPhone/Mac, Android, Windows); caben más números por línea
		narrow: "'Avenir Next Condensed', 'Roboto Condensed', sans-serif-condensed, 'Arial Narrow', system-ui, sans-serif",
		mono: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
	}
	const ALL = [...VARS, 'line-strong', 'bid-bg', 'ask-bg', 'accent-bg', 'warn-bg', 'sans', 'mono']

	// Lo que sale de una apariencia; sin Pro (pro = false) solo claro u oscuro
	function apply(look, pro = true) {
		const l = look ?? { preset: 'dark' }
		const preset = BASE[l.preset] ? l.preset : 'dark'
		const skin = PRO.includes(preset) && pro ? preset : null
		root.dataset.theme = BASE[preset]
		if (skin) root.dataset.skin = skin
		else delete root.dataset.skin
		delete root.dataset.cb
		for (const k of ALL) root.style.removeProperty(`--${k}`)
		if (!pro) return
		for (const [k, c] of Object.entries(l.vars ?? {})) {
			if (!VARS.includes(k) || !/^#[0-9a-f]{6}$/i.test(c)) continue
			root.style.setProperty(`--${k}`, c)
			if (SOFT[k]) root.style.setProperty(`--${SOFT[k][0]}`, `color-mix(in srgb, ${c} ${SOFT[k][1]}%, transparent)`)
			if (k === 'line') root.style.setProperty('--line-strong', `color-mix(in srgb, ${c} 75%, #8a8a8a)`)
		}
		if (l.sans && l.sans !== 'system' && FONTS[l.sans]) root.style.setProperty('--sans', FONTS[l.sans])
		if (l.num && l.num !== 'mono' && FONTS[l.num]) root.style.setProperty('--mono', FONTS[l.num])
	}

	// La guardada; si no hay, la de antes (tema claro/oscuro y tema Pro por separado)
	function saved() {
		try {
			const l = JSON.parse(localStorage.getItem('look') || 'null')
			if (l && BASE[l.preset]) return l
			const t = JSON.parse(localStorage.getItem('theme') || 'null')
			const sk = JSON.parse(localStorage.getItem('skin') || 'null')
			return { preset: PRO.includes(sk) ? sk : t === 'light' ? 'light' : 'dark', vars: {}, at: 0 }
		} catch {
			return { preset: 'dark', vars: {}, at: 0 }
		}
	}

	window.TPLook = { apply, saved, VARS, FONTS: Object.keys(FONTS), PRO, BASE }
	apply(saved())
})()

// El color de tema (zona superior del navegador en el móvil) sigue a la apariencia, no al sistema
;(() => {
	const sync = () => {
		const c = getComputedStyle(document.documentElement).getPropertyValue('--surface').trim()
		if (c) for (const m of document.querySelectorAll('meta[name="theme-color"]')) m.content = c
	}
	sync()
	new MutationObserver(sync).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-skin', 'style'] })
})()
