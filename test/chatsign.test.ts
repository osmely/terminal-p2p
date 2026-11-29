import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CHAT_SIGN, chatSignOn, signed } from '../src/broker/routes.ts'

test('firma en el chat: puesta salvo que se quite en este navegador', () => {
	const g = globalThis as { localStorage?: { getItem(k: string): string | null } }
	const prev = g.localStorage
	const box = new Map<string, string>()
	g.localStorage = { getItem: (k) => box.get(k) ?? null }
	try {
		assert.equal(chatSignOn(), true)
		assert.equal(signed('Hola. Vendo 50 QUSD desde Terminal P2P.'), `Hola. Vendo 50 QUSD desde Terminal P2P.\n${CHAT_SIGN}`)
		assert.equal(CHAT_SIGN, '⚡ Opero con Terminal P2P · terminalp2p.com')
		box.set('tp.chatSign', '0')
		assert.equal(chatSignOn(), false)
		assert.equal(signed('Hola.'), 'Hola.')
	} finally {
		g.localStorage = prev
	}
})
