const JZZ = require('jzz')
const { Writable, Readable } = require('stream')
const Constant = require('./constant')

const CHUNK = 210 // data bytes per packet (= 240 bytes once 7-bit encoded)
const MAX_DRIVES = 16 // safeguard for listDrives
const TERM_CLEAR_LINE = "\r\x1B[K"

class YamahaHelper {
	/**
	 * Helper for Yamaha keyboards (thanks Claude)
	 * @param {object} portIn  MIDI input port (keyboard responses)
	 * @param {object} portOut MIDI output port (commands sent to the keyboard)
	 */
	constructor(portIn, portOut) {
		this.portIn = portIn
		this.portOut = portOut
	}

	/**
	 * Enable SMART mode
	 */
	async enableSmart() {
		// This enables something to get the permissions (reading folders, i guess)
		await this.send([0xf0, 0x43, 0x50, 0x00, 0x00, 0x00, 0x01, 0xf7])
		await this.send([0xf0, 0x43, 0x50, 0x00, 0x00, 0x02, 0x01, 0xf7])
		await this.send([0xf0, 0x43, 0x50, 0x00, 0x00, 0x01, 0x01, 0xf7])

		await this.send(Constant.SMART_ON, { filter: msg => msg[5] === 0x01 && msg[6] === 0x02 && msg[7] === 0x01 })

		// idk...
		// await this.send([0xf0, 0x43, 0x50, 0x00, 0x05, 0x0b, 0x00, 0x00, 0xf7])
		// await this.send([0xf0, 0x43, 0x50, 0x00, 0x05, 0x06, 0x00, 0x00, 0xf7])
		// await this.send([0xf0, 0x43, 0x50, 0x00, 0x05, 0x0b, 0x00, 0x00, 0xf7])
	}

	/**
	 * Disable SMART mode
	 */
	async disableSmart() {
		await this.send(Constant.SMART_OFF, { filter: msg => msg[5] === 0x01 && msg[6] === 0x02 && msg[7] === 0x00 })
	}

	/**
	 * Check SMART mode
	 */
	async checkSmart() {
		let result = await this.send([0xf0, 0x43, 0x50, 0x00, 0x00, 0x01, 0x01, 0xf7], {
			filter: r => r[4] === 0x00 && r[5] === 0x01 && r[6] === 0x02
		})

		return result[7] == 0x01
	}

	/**
	 * List the keyboard's drives (e.g. USER, USB1)
	 * @returns {Promise<{index: number, name: string, isRemovable: boolean}[]>}
	 */
	async listDrives() {
		const info = await this.send([0xf0, 0x43, 0x50, 0x00, 0x00, 0x00, 0x01, 0xf7], {
			filter: r => r[4] === 0x00 && r[5] === 0x00 && r[6] === 0x02
		})
		const count = Math.min(info[8], MAX_DRIVES)
		const drives = []

		for(let index = 0; index < count; index++) {
			const reply = await this.send([0xf0, 0x43, 0x50, 0x00, 0x05, 0x0b, 0x00, index, 0xf7])

			if(!isDriveInfo(reply))
				throw new Error(`Drive ${index}: unexpected response ${hex(reply)}`)

			drives.push({ index, name: parseDriveName(reply), isRemovable: (reply[7] & 0x40) === 0 })
		}

		return drives
	}

	/**
	 * List a folder with more informations
	 * @example await listDirectoryEntries("0:\\STYLE\\*.*")
	 * @returns {Promise<{name: string, isDirectory: boolean, size: number, date: string}[]>}
	 */
	async listDirectoryEntries(path) {
		const entries = []
		let reply = await this.send([0xf0, 0x43, 0x50, 0x00, 0x05, 0x04, 0x00, 0x3f, 0x00, ...packedPath(path), 0xf7])

		for(let i = 0; i < 1000 && !isEndOfListing(reply); i++) {
			entries.push(parseEntry(reply))
			reply = await this.send(Constant.NEXT_ENTRIES)
		}

		return entries
	}

	/**
	 * List a folder, e.g. "0:\\STYLE\\*.*"
	 * @example await listDirectory("0:\\STYLE\\*.*")
	 * @returns {Promise<string[]>}
	 */
	async listDirectory(path) {
		let list = await this.listDirectoryEntries(path)
		return list.map(e => e.name)
	}

	/**
	 * Send a file to the keyboard
	 * @example await uploadFile("0:\\STYLE\\Style.prs")
	 * @param {string} path Remote path
	 * @param {Uint8Array} data
	 * @param {function} onProgress
	 */
	async uploadFile(path, data, onProgress = this.makeProgressLogger) {
		// 1. Announcement: name + size
		let reply = await this.send([
			0xf0, 0x43, 0x50, 0x00, 0x06, 0x01,
			0x00, 0x05, 0x00,
			...int7(data.length),
			0x05, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
			...packedPath(path),
			0xf7
		])

		if(!isAck(reply))
			throw new Error("Path not authorized.")

		// 2. Data: packets of 210 bytes (= 240 bytes once encoded), each one acknowledged
		const packets = Math.ceil(data.length / CHUNK)

		for(let i = 0, n = 0; i < data.length; i += CHUNK, n++) {
			const body = [0x02, 0x02, n & 0x7f, ...pack7(data.slice(i, i + CHUNK))]
			const checksum = -body.reduce((a, b) => a + b, 0) & 0x7f

			reply = await this.send([
				0xf0, 0x43, 0x50, 0x01,
				body.length >> 7, body.length & 0x7f,
				...body,
				checksum,
				0xf7,
			])

			if(!isAck(reply)) {
				onProgress({ clearTerminal: true })

				if(isCancel(reply))
					throw new Error("Transfer cancelled")
				throw new Error(`Packet ${n} rejected: ${hex(reply)}`)
			}

			const sent = Math.min(i + CHUNK, data.length)
			const percent = Math.floor((sent / data.length) * 100)

			onProgress({ path, percent, sent, total: data.length, packet: n + 1, packets })
		}

		onProgress({ clearTerminal: true })

		// 3. End of file (the keyboard responds "03 03")
		await this.send(Constant.END_OF_FILE)
	}

	/**
	 * Send a file to the keyboard through a Writable stream
	 * 
	 * Return a Writable that the caller uses to write the data
	 * 
	 * Each written chunk is immediately sent to the keyboard
	 * @example const stream = await uploadFileStream("0:\\STYLE\\Style.prs", 4096)
	 * @param {string} path destination path (e.g. "0:\\STYLE\\mon.prs")
	 * @param {number} fileSize total file size (for the announcement)
	 * @param {function} onProgress progress callback
	 * @returns {Promise<Writable>} Writable stream to write the data to
	 */
	async uploadFileStream(path, fileSize, onProgress = this.makeProgressLogger) {
		// 1. Announcement: name + size
		let reply = await this.send([
			0xf0, 0x43, 0x50, 0x00, 0x06, 0x01,
			0x00, 0x05, 0x00,
			...int7(fileSize),
			0x05, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
			...packedPath(path),
			0xf7
		])

		if(!isAck(reply))
			throw new Error("Path not authorized.")

		let packetNum = 0
		let sent = 0

		// Create the Writable that sends each chunk to the keyboard
		const writable = new Writable({
			async write(chunk, encoding, callback) {
				try {
					for (let i = 0; i < chunk.length; i += CHUNK) {
						const slice = chunk.slice(i, Math.min(i + CHUNK, chunk.length))
						const body = [0x02, 0x02, packetNum & 0x7f, ...pack7(slice)]
						const checksum = -body.reduce((a, b) => a + b, 0) & 0x7f

						reply = await this.send([
							0xf0, 0x43, 0x50, 0x01,
							body.length >> 7, body.length & 0x7f,
							...body,
							checksum,
							0xf7,
						])

						if(!isAck(reply)) {
							onProgress({ clearTerminal: true })

							if(isCancel(reply))
								return callback(new Error("Transfer cancelled"))
							return callback(new Error(`Packet ${packetNum} rejected: ${hex(reply)}`))
						}

						sent += slice.length
						packetNum++

						const percent = Math.floor((sent / fileSize) * 100)
						onProgress({ path, percent, sent, total: fileSize, packet: packetNum, packets: Math.ceil(fileSize / CHUNK) })
					}
					callback()
				} catch (err) {
					callback(err)
				}
			},
			async final(callback) {
				try {
					onProgress({ clearTerminal: true })
					// 3. End of file (the keyboard responds "03 03")
					await this.send(Constant.END_OF_FILE)
					callback()
				} catch (err) {
					callback(err)
				}
			}
		})

		return writable
	}

	/**
	 * Download a file from the keyboard, e.g. "0:\\STYLE\\mon.prs"
	 * @example await downloadFile("0:\\STYLE\\Style.prs")
	 * @returns {Promise<Buffer>} the file contents
	 */
	async downloadFile(filePath, onProgress = this.makeProgressLogger) {
		const stream = await this.downloadFileStream(filePath, onProgress)
		const chunks = []

		for await (const chunk of stream)
			chunks.push(chunk)

		return Buffer.concat(chunks)
	}

	/**
	 * Download a file from the keyboard through a Stream
	 * @example const stream = await downloadFileStream("0:\\STYLE\\Style.prs")
	 * @param {string} filePath source path (e.g. "0:\\STYLE\\mon.prs")
	 * @returns {Promise<Readable>} Readable stream; `totalSize` contains the announced size
	 */
	async downloadFileStream(filePath, onProgress = this.makeProgressLogger) {
		const reply = await this.send([0xf0, 0x43, 0x50, 0x00, 0x06, 0x00, 0x01, 0x00, ...packedPath(filePath), 0xf7])

		if(!isFileInfo(reply))
			throw new Error("Download rejected: " + hex(reply))

		const total = parseFileSize(reply)
		const packets = Math.ceil(total / CHUNK)
		let packetNum = 0
		let received = 0

		const readable = new Readable({
			read: async () => {
				try {
					// Acknowledge the header (or the previous packet): the keyboard sends the next one
					const reply = await this.send(Constant.ACK)

					if(isEndOfFile(reply)) {
						// The keyboard responds "05 7f": it MUST be read, otherwise it is mistaken for the response to the next command
						await this.send(Constant.ACK_END_OF_FILE)
						onProgress({ clearTerminal: true })

						if(received !== total)
							throw new Error(`Incomplete file: ${received}/${total} bytes`)
						return readable.push(null)
					}

					if(isCancel(reply))
						throw new Error("Transfer cancelled")

					const data = parseDataPacket(reply, packetNum)
					received += data.length
					packetNum++

					const percent = total ? Math.floor((received / total) * 100) : 100
					onProgress({ path: filePath, percent, sent: received, total, packet: packetNum, packets, isDownload: true })

					readable.push(Buffer.from(data))
				} catch (err) {
					onProgress({ clearTerminal: true })
					readable.destroy(err)
				}
			}
		})

		readable.totalSize = total

		return readable
	}

	/** Create a progress display: a single console line, updated in place */
	makeProgressLogger({ path, percent, sent, total, packet, packets, isDownload = false, clearTerminal = false }) {
		if(clearTerminal) {
			process.stdout.write(TERM_CLEAR_LINE)
		} else {
			const filled = Math.round(percent / 5)
			const bar = "#".repeat(filled) + "-".repeat(20 - filled)
			const name = path.split("\\").pop()

			process.stdout.write(`${isDownload ? "Downloading" : "Uploading"} ${name} [${bar}] ${percent}%  (${Math.floor(sent / 1024)}/${Math.floor(total / 1024)} KB, packet ${packet}/${packets}) \r`)
		}
	}

	/**
	 * Delete a file from the keyboard
	 * @param {string} path
	 */
	async deleteFile(path) {
		await this.send([0xf0, 0x43, 0x50, 0x00, 0x05, 0x01, 0x00, 0x00, 0x00, ...packedPath(path), 0xf7])
	}

	/**
	 * Rename a file or folder
	 * @param {string} oldPath
	 * @param {string} newPath
	 */
	async renameFile(oldPath, newPath) {
		await this.send([
			0xf0, 0x43, 0x50, 0x00, 0x05, 0x02, 0x00, 0x01, 0x00,
			...packedPath(oldPath), 0x00,
			...packedPath(newPath),
			0xf7
		])
	}

	/**
	 * Create a folder
	 * @param {string} path
	 */
	async createFolder(path) {
		await this.send([0xf0, 0x43, 0x50, 0x00, 0x05, 0x00, 0x00, 0x01, 0x00, ...packedPath(path), 0xf7])
	}

	/**
	 * Deletes a folder
	 * @param {string} path
	 */
	async deleteFolder(path) {
		await this.send([0xf0, 0x43, 0x50, 0x00, 0x05, 0x03, 0x00, 0x01, 0x00, ...packedPath(path), 0xf7])
	}

	/**
	 * Selects a style from its Yamaha number (14-bit encoded)
	 * @param {number} styleNumber
	 * @returns {Promise}
	 */
	selectStyle(styleNumber) {
		if (!Number.isInteger(styleNumber) || styleNumber < 0 || styleNumber > 0x3fff)
			throw new RangeError("The style number must be an integer between 0 and 16383")

		return this.send([
			0xf0, 0x43, 0x73, 0x01, 0x51, 0x05,
			0x00, 0x03, 0x04, 0x00, 0x00,
			(styleNumber >> 7) & 0x7f,
			styleNumber & 0x7f,
			0xf7
		], { filter: msg => msg[2] === 0x7e && msg[3] === 0x01 })
	}

	/**
	 * Asks the keyboard to load a registration
	 * @param {string} path
	 */
	async loadRegistration(path) {
		await this.send([0xf0, 0x43, 0x73, 0x01, 0x52, 0x26, 0x03, 0x00, 0x00, 0x00, ...cstr(path), 0xf7], { wait: false })
	}

	/**
	 * "52 25 11": the keyboard responds, then sends 5 more spontaneous messages
	 * (effect settings, "43 7e" ×2…). We read them all, otherwise they shift the
	 * responses to the following commands.
	 */
	async sendCmd5225() {
		await this.send(Constant.CMD_52_25)
		for(let i = 0; i < 5; i++) {
			try {
				await this.waitData()
			} catch (e) {
				return
			}
		}
	}

	/**
	 * Get keyboard's name
	 * @returns {Promise<string>}
	 */
	async getKeyboardName() {
		const reply = await this.send([0xF0, 0x43, 0x50, 0x00, 0x00, 0x07, 0x01, 0xF7])
		const length = reply[7]
		const name = []

		for(const c of unpack7(reply.slice(8, 8 + length))) {
			if(!c) break
			name.push(String.fromCharCode(c))
		}

		return name.join("")
	}

	/**
	 * Sets the Scale Tuning
	 * @param {number} type Type (Main = `0x00`, Sub = `0x01`)
	 * @param  {...number} values Values for each note (-64 to +63)
	 */
	async setScaleTuning(type, values) {
		let data = Array(12).fill(0x40).map((x, i) => x + (values[i] ?? 0))
		await this.send([0xF0, 0x43, 0x73, 0x01, 0x52, 0x2F, 0x02, type, 0x40, ...data, 0xF7], { wait: false })
	}

	waitData(filter) {
		return this.waitForMidi(this.portIn, {
			filter: (msg) => msg[0] == 0xF0 && msg[1] == 0x43 && (!filter || filter(msg)), // Yamaha SysEx ("43 50 …" but also "43 73 …" after 52 25 11)
			timeout: 3000
		})
	}

	/**
	 * Waits for a MIDI message on an input port
	 * @param {object} port port opened via openMidiIn()
	 * @param {object} [options]
	 * @param {function} [options.filter] (msg) => boolean  by default, accepts everything
	 * @param {number} [options.timeout] max delay in ms (0 = unlimited)
	 * @returns {Promise<object>} the received message
	 */
	waitForMidi(port, { filter = () => true, timeout = 0 } = {}) {
		return new Promise((resolve, reject) => {
			let timer = null

			const widget = JZZ.Widget({
				_receive(msg) {
					if(!filter(msg)) return
					cleanup()
					resolve(msg)
				}
			})

			function cleanup() {
				if(timer)
					clearTimeout(timer)
				port.disconnect(widget)
			}

			port.connect(widget)

			if(timeout > 0) {
				timer = setTimeout(function() {
					cleanup()
					reject(new Error(`Timeout: no MIDI message received in ${timeout} ms`))
				}, timeout)
			}
		})
	}

	/** Send a message (hex string or byte array) then, if wait is set, returns the response as bytes. */
	async send(msg, { wait = true, filter } = {}) {
		await this.sendData(typeof msg === 'string' ? msg.split(" ").map(d => parseInt(d, 16)) : msg)
		return wait ? toBytes(await this.waitData(filter)) : null
	}

	sendData(data) {
		return this.portOut.send(...data)
	}

	/**
	 * Close the MIDI ports
	 */
	async close() {
		await this.portIn.close()
		await this.portOut.close()
	}
}

const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(" ")

/** waitData() response -> byte array (accepts hex string, array, Uint8Array, MIDI event) */
function toBytes(reply) {
	if (reply == null) return []
	if (typeof reply === "string") return reply.trim().split(/\s+/).map((h) => parseInt(h, 16))
	return Array.from(reply.data ?? reply)
}

/** Text -> ASCII bytes, with a trailing 0 (C string) */
const cstr = (text) => [...Array.from(text, (c) => c.charCodeAt(0)), 0]

/**
 * Yamaha "7-bit" encoding: for each group of 7 bytes, one flags byte
 * (bit 6 = MSB of the 1st byte … bit 0 = MSB of the 7th), then the 7 bytes
 * stripped of their most significant bit
 */
function pack7(bytes) {
	const out = []
	for (let i = 0; i < bytes.length; i += 7) {
		const group = Array.from(bytes.slice(i, i + 7))
		let flags = 0
		group.forEach((b, k) => {
			if (b & 0x80) flags |= 1 << (6 - k)
		})
		out.push(flags, ...group.map((b) => b & 0x7f))
	}
	return out
}

/** Inverse operation of pack7 */
function unpack7(bytes) {
	const out = []
	for (let i = 0; i < bytes.length; i += 8) {
		bytes.slice(i + 1, i + 8).forEach((v, k) => out.push(v | (bytes[i] & (1 << (6 - k)) ? 0x80 : 0)))
	}
	return out
}

/** Integer -> 4 bytes of 7 bits (most significant first) */
const int7 = (n) => [(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]

/** Path -> [encoded length, ...7-bit encoded path] */
function packedPath(path) {
	const packed = pack7(cstr(path))
	return [packed.length, ...packed]
}

// ---------------------------------------------------------------------------
// Protocol
// ---------------------------------------------------------------------------

// Keyboard responses
const isAck = (r) => r[4] === 0x03 && r[5] === 0x00 // f0 43 50 00 03 00 f7
const isEndOfListing = (r) => r[4] === 0x05 && r[5] === 0x7f // f0 43 50 00 05 7f 01 …
const isCancel = (r) => r[4] === 0x00 && r[5] === 0x04 // f0 43 50 00 00 04 02 f7
const isFileInfo = (r) => r[4] === 0x06 && r[5] === 0x01 && r[6] === 0x00 // f0 43 50 00 06 01 00 <n> <size on n bytes> …
const isEndOfFile = (r) => r[4] === 0x03 && r[5] === 0x02 // f0 43 50 00 03 02 f7
const isDriveInfo = (r) => r[4] === 0x05 && r[5] === 0x0b && r[6] === 0x01 // f0 43 50 00 05 0b 01 <attr> 00 00 <length> <7-bit encoded name> f7

/** Drive name in the "05 0b 01" response: length at index 10, 7-bit encoded name after it (no trailing 0). */
function parseDriveName(reply) {
	const name = []

	for(const c of unpack7(reply.slice(11, 11 + reply[10]))) {
		if(!c) break
		name.push(String.fromCharCode(c))
	}

	return name.join("")
}

/** File size in the "06 01" response: n bytes of 7 bits (most significant first) after the n byte */
function parseFileSize(reply) {
	let size = 0

	for(let i = 1; i <= reply[7]; i++)
		size = size * 128 + reply[7 + i]

	return size
}

/**
 * Decodes a data packet sent by the keyboard:
 *   f0 43 50 01 <length on 2 bytes> 02 02 <packet no.> <7-bit encoded data> <checksum> f7
 * @returns {number[]} the file bytes contained in this packet
 */
function parseDataPacket(reply, expectedNum) {
	if(reply[3] !== 0x01 || reply[6] !== 0x02 || reply[7] !== 0x02)
		throw new Error(`Unexpected packet ${expectedNum}: ${hex(reply)}`)

	const bodyLength = (reply[4] << 7) | reply[5]
	const body = reply.slice(6, 6 + bodyLength)
	const checksum = reply[6 + bodyLength]

	if(((-body.reduce((a, b) => a + b, 0)) & 0x7f) !== checksum)
		throw new Error(`Packet ${expectedNum}: invalid checksum`)
	if(reply[8] !== (expectedNum & 0x7f))
		throw new Error(`Packet ${expectedNum}: received number ${reply[8]}, lost packet?`)

	return unpack7(body.slice(3))
}

/**
 * Decodes a listing entry ("05 04" / "05 05" response):
 *   f0 43 50 00 05 05 01 <attr> <ASCII date> <n> <n size bytes> 00 <length> <7-bit encoded name> (00) f7
 * - attr 0x10 = folder
 * - the date is text (bytes >= 0x20): the first byte < 0x20 that follows is "n"
 * - the size is on n bytes of 7 bits (most significant first).
 * (Replaces entryName, which guessed the name's position and was sometimes wrong.)
 */
function parseEntry(reply) {
	let p = 8
	while(p < reply.length && reply[p] >= 0x20)
		p++
	const date = formatDate(String.fromCharCode(...reply.slice(8, p)))

	const n = reply[p]
	let size = 0
	for(let i = 1; i <= n; i++)
		size = size * 128 + reply[p + i]

	const lengthPos = p + n + 2 // skip the 00 separator byte
	const packed = reply.slice(lengthPos + 1, lengthPos + 1 + reply[lengthPos])
	const name = []

	for(let c of unpack7(packed)) {
		if(!c) break
		name.push(String.fromCharCode(c))
	}

	return {
		name: name.join(""),
		isDirectory: (reply[7] & 0x10) !== 0,
		size,
		date
	}
}

/**
 * Format date
 * @param {string} rawData
 * @returns {Date}
 */
function formatDate(rawData) {
	const match = /^(\d{4})([ \d]\d)([ \d]\d)([ \d]\d)([ \d]\d)([ \d]\d)$/.exec(rawData)
	if(!match)
		return new Date(NaN)

	const [year, month, day, hour, minute, second] = match.slice(1).map(Number)
	return new Date(year, month - 1, day, hour, minute, second)
}

module.exports = YamahaHelper