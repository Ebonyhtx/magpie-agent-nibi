// The rule surgery, against a doc shaped like a real NIBI provider_config.json
// (the user's other providers — here deepseek — must survive every operation).

import test from "node:test"
import assert from "node:assert/strict"
import { emptyDoc, restore, selectionFrom, syncSelection } from "../lib/nibi-config.mjs"

// A scratch pick: the gateway at its root (an anthropic-messages provider is
// asked at baseUrl + /v1/messages), two models ticked.
const SELECTION = selectionFrom({
	gateway: { url: "http://127.0.0.1:3425", key: "magpie-nibi" },
	models: [
		{
			id: "glm/glm-5.3",
			name: "GLM-5.3",
			context: 200000,
			output: 500000, // above the cap: rules must hold 128000, not the vendor's number
			images: true,
			efforts: ["minimal", "low", "medium", "high", "none"],
			modalities: { input: ["text", "image", "video"] },
		},
		{ id: "deepseek/pro", name: "pro · DeepSeek", context: 0, output: 0, images: false, efforts: [] },
	],
})

function userDoc() {
	return {
		schemaVersion: 1,
		config: {
			providerConfigRules: {
				providerRules: [
					{
						providerId: "deepseek",
						providerName: "DeepSeek",
						enabled: true,
						config: {
							group: "standard-personal",
							access: { type: "api-key", apiKey: "sk-user" },
							api: { type: "anthropic-messages", baseUrl: "https://api.deepseek.com" },
							personalModelIds: ["deepseek-chat"],
							modelOrder: ["deepseek-chat"],
						},
					},
				],
			},
			modelConfigRules: {
				providerModelRules: [
					{ providerId: "deepseek", modelId: "deepseek-chat", config: { properties: { contextWindow: 64000 } } },
				],
				manualProviderModelRules: [],
			},
		},
	}
}

test("wiring appends magpie's provider beside the user's own", () => {
	const doc = userDoc()
	const { config, changed } = syncSelection(doc, SELECTION)
	assert.equal(changed, true)

	const rules = config.config.providerConfigRules.providerRules
	assert.equal(rules.length, 2)
	assert.equal(rules[0].providerId, "deepseek") // the user's rule first, untouched
	assert.deepEqual(rules[0], userDoc().config.providerConfigRules.providerRules[0])

	const magpie = rules[1]
	assert.equal(magpie.providerId, "magpie")
	assert.equal(magpie.providerName, "magpie")
	assert.equal(magpie.enabled, true)
	assert.equal(magpie.config.group, "standard-personal")
	assert.deepEqual(magpie.config.access, { type: "api-key", apiKey: "magpie-nibi" })
	assert.deepEqual(magpie.config.api, { type: "anthropic-messages", baseUrl: "http://127.0.0.1:3425" })
	// every ticked model is listed, one set by hand included
	assert.deepEqual(magpie.config.personalModelIds, ["glm/glm-5.3", "deepseek/pro"])
	assert.deepEqual(magpie.config.modelOrder, ["glm/glm-5.3", "deepseek/pro"])
})

test("wiring writes a rule per model, NIBI's caps applied", () => {
	const { config } = syncSelection(userDoc(), SELECTION)
	const rules = config.config.modelConfigRules.providerModelRules
	assert.equal(rules.filter((r) => r.providerId === "deepseek").length, 1) // the user's kept
	const glm = rules.find((r) => r.providerId === "magpie" && r.modelId === "glm/glm-5.3")
	assert.ok(glm)
	assert.equal(glm.config.properties.contextWindow, 200000)
	assert.deepEqual(glm.config.properties.inputFormat, { supportsImage: true, supportsVideo: true })
	assert.equal(glm.config.optionSpecs.maxOutputTokens.max, 128000) // capped, not 500000
	// none → disabled, order kept
	assert.deepEqual(glm.config.optionSpecs.reasoningLevel.values, ["minimal", "low", "medium", "high", "disabled"])

	// a model with nothing known about it gets properties alone
	const pro = rules.find((r) => r.providerId === "magpie" && r.modelId === "deepseek/pro")
	assert.ok(pro)
	assert.deepEqual(pro.config.properties.inputFormat, { supportsImage: false })
	assert.equal(pro.config.optionSpecs, undefined)
})

test("a model the user set by hand in NIBI keeps their rule", () => {
	const doc = userDoc()
	doc.config.modelConfigRules.manualProviderModelRules.push({
		providerId: "magpie",
		modelId: "glm/glm-5.3",
		config: { properties: { contextWindow: 999999 } },
	})
	const { config } = syncSelection(doc, SELECTION)
	const rules = config.config.modelConfigRules.providerModelRules
	// no fresh rule written over the manual one
	assert.equal(rules.filter((r) => r.providerId === "magpie" && r.modelId === "glm/glm-5.3").length, 0)
	// and the manual rule stands
	const manual = config.config.modelConfigRules.manualProviderModelRules
	assert.equal(manual.length, 1)
	assert.equal(manual[0].config.properties.contextWindow, 999999)
	// …while the unticked model still gets magpie's rule
	assert.ok(rules.find((r) => r.providerId === "magpie" && r.modelId === "deepseek/pro"))
	// and the ticked list still carries the hand-set model
	const magpie = config.config.providerConfigRules.providerRules.find((r) => r.providerId === "magpie")
	assert.deepEqual(magpie.config.personalModelIds, ["glm/glm-5.3", "deepseek/pro"])
})

test("wiring is idempotent: the second tick changes nothing", () => {
	const doc = userDoc()
	syncSelection(doc, SELECTION)
	const once = JSON.stringify(doc)
	const { changed } = syncSelection(doc, SELECTION)
	assert.equal(changed, false)
	assert.equal(JSON.stringify(doc), once)
})

test("what the user set on magpie's provider in NIBI stays", () => {
	const doc = emptyDoc()
	syncSelection(doc, SELECTION)
	const rule = doc.config.providerConfigRules.providerRules[0]
	rule.providerName = "我的 magpie"
	rule.enabled = false // turned off in NIBI
	rule.config.api.baseUrl = "http://192.168.1.10:3425" // a magpie on another machine
	rule.extraKey = "keep me"

	const { config } = syncSelection(doc, SELECTION)
	const magpie = config.config.providerConfigRules.providerRules[0]
	assert.equal(magpie.providerName, "我的 magpie")
	assert.equal(magpie.enabled, false)
	assert.equal(magpie.extraKey, "keep me")
	// the address a sync finds stays, but the key and model list are magpie's
	assert.equal(magpie.config.api.baseUrl, "http://192.168.1.10:3425")
	assert.deepEqual(magpie.config.access, { type: "api-key", apiKey: "magpie-nibi" })
	assert.deepEqual(magpie.config.personalModelIds, ["glm/glm-5.3", "deepseek/pro"])
})

test("unwiring takes magpie's entries out alone", () => {
	const doc = userDoc()
	const wired = syncSelection(doc, SELECTION).config
	const { config, changed } = restore(wired)
	assert.equal(changed, true)
	assert.deepEqual(config, userDoc()) // byte-for-byte the user's shape again
})

test("unwiring is idempotent and a file magpie never wired is left alone", () => {
	const doc = userDoc()
	assert.equal(restore(doc).changed, false) // nothing of magpie's: no touch
	assert.deepEqual(doc, userDoc())

	const wired = syncSelection(userDoc(), SELECTION).config
	assert.equal(restore(wired).changed, true)
	assert.equal(restore(wired).changed, false)
})

test("unwiring also takes magpie's manual rules out, the user's stay", () => {
	const doc = emptyDoc()
	syncSelection(doc, SELECTION)
	doc.config.modelConfigRules.manualProviderModelRules.push(
		{ providerId: "magpie", modelId: "glm/glm-5.3", config: { properties: {} } },
		{ providerId: "deepseek", modelId: "deepseek-chat", config: { properties: {} } },
	)
	const { config } = restore(doc)
	assert.deepEqual(config.config.modelConfigRules.manualProviderModelRules, [
		{ providerId: "deepseek", modelId: "deepseek-chat", config: { properties: {} } },
	])
})

test("a fresh document gets magpie wired with the whole schema", () => {
	const { config, changed } = syncSelection(undefined, SELECTION)
	assert.equal(changed, true)
	assert.equal(config.schemaVersion, 1)
	assert.equal(config.config.providerConfigRules.providerRules[0].providerId, "magpie")
	assert.equal(config.config.modelConfigRules.providerModelRules.length, 2)
	assert.deepEqual(config.config.modelConfigRules.manualProviderModelRules, [])
})

test("an empty tick list wires the provider with no models", () => {
	const sel = selectionFrom({ gateway: { url: "http://127.0.0.1:3425", key: "k" }, models: [] })
	const { config } = syncSelection(userDoc(), sel)
	const magpie = config.config.providerConfigRules.providerRules[1]
	assert.deepEqual(magpie.config.personalModelIds, [])
	assert.equal(config.config.modelConfigRules.providerModelRules.filter((r) => r.providerId === "magpie").length, 0)
})

test("selectionFrom reads magpie's scratch file, and refuses a broken one", () => {
	assert.deepEqual(selectionFrom({ gateway: { url: " http://x:1 ", key: "k" }, models: [null, { id: "a" }, {}] }), {
		gateway: { url: "http://x:1", key: "k" },
		models: [{ id: "a", name: "a", context: 0, output: 0, images: false, efforts: [], modalities: undefined }],
	})
	assert.equal(selectionFrom(null), null)
	assert.equal(selectionFrom({}), null)
	assert.equal(selectionFrom({ gateway: { url: "", key: "k" } }), null)
	assert.equal(selectionFrom({ gateway: { url: "http://x", key: "" } }), null)
})
