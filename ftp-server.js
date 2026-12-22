const JZZ = require('jzz')
const { FtpSrv } = require('ftp-srv')
const { Writable } = require('stream')
const YamahaHelper = require('./lib/helper')

const midi = JZZ()
const portOut = midi.openMidiOut("Digital Keyboard")
const portIn = midi.openMidiIn("Digital Keyboard")

const ftpServer = new FtpSrv({
	url: "ftp://0.0.0.0:2121",
	anonymous: true
})
const helper = new YamahaHelper(portIn, portOut)

ftpServer.log.info = (_, msg) => console.log(`INFO => ${msg}`)
ftpServer.log.warn = (msg) => console.warn(`WARN => ${msg}`)
ftpServer.log.error = (msg) => console.error(`ERROR => ${msg}`)

ftpServer.on('login', function(data, resolve, reject) {
	console.log(`New connection from ${data.connection.ip}`)

	let currentDirectory = "/"
	let drivesCache = []

	const convertPath = (path) => {
		let arr = path.split("/").filter(p => p && p !== ".")
		let drive = drivesCache.filter(d => d.name === arr[0])[0]
		let index = 0

		if(drive) {
			index = drive.index
			arr.shift()
		}

		return `${index}:\\${arr.join("\\")}`
	}

	resolve({
		fs: {
			cwd() {
				console.log("CWD")
				return currentDirectory
			},
			currentDirectory() {
				console.log("CURRENT DIR")
				return currentDirectory
			},
			async chdir(path) {
				console.log("CHDIR", path)
				await enableSmart()

				let arrayDir = currentDirectory.split('/').filter(p => p)

				if(drivesCache.length == 0)
					drivesCache = await helper.listDrives()

				if(path == "..")
					arrayDir.pop()
				else if(path.startsWith("/"))
					arrayDir = path.split('/').filter(p => p)
				else if(path != ".")
					arrayDir.push(...path.split('/').filter(p => p))

				let remoteDir = await helper.listDirectory(convertPath("/" + arrayDir.join("/")))

				if(remoteDir.length > 0)
					currentDirectory = "/" + arrayDir.join("/")

				return currentDirectory
			},
			async get(fileName) {
				console.log("GET", fileName)
				await enableSmart()

				let path = convertPath(currentDirectory + fileName)
				let remotePath = await helper.listDirectoryEntries(path)

				if(remotePath[0])
					return new FileStat(remotePath[0].name, remotePath[0].isDirectory ? "d" : "", remotePath[0].size, remotePath[0].date)
				return new FileStat(".", "d", 0, 0)
			},
			async list(path) {
				console.log("LIST", path)
				await enableSmart()

				if(currentDirectory == "/" && path == ".") {
					drivesCache = await helper.listDrives()

					return drivesCache.map(e => new FileStat(e.name, "d", 0, new Date()))
				}

				let pathRemote = convertPath(path.startsWith("/") ? path : currentDirectory + "/" + path) + "\\*.*"
				let entries = await helper.listDirectoryEntries(pathRemote)

				return entries.map(e => new FileStat(e.name, e.isDirectory ? "d" : "", e.size, e.date))
			},
			async read(fileName) {
				console.log("READ", fileName)
				await enableSmart()

				const stream = await helper.downloadFileStream(convertPath(currentDirectory + "/" + fileName))

				return {
					stream,
					fileName
				}
			},
			async write(fileName) {
				console.log("WRITE", fileName)
				await enableSmart()

				let buffer = []

				const stream = new Writable({
					write(chunk, encoding, callback) {
						buffer.push(...chunk)
						callback()
					},
					async final(callback) {
						await helper.uploadFile(convertPath(currentDirectory + "/" + fileName), Uint8Array.from(buffer))
							.catch(callback)
							.then(callback)
					}
				})

				return {
					stream,
					fileName
				}
			},
			async delete(path) {
				console.log("DELETE", path)
				await enableSmart()

				await helper.deleteFile(convertPath(currentDirectory + "/" + path))
			},
			async mkdir(path) {
				console.log("MAKE DIR", path)
				await enableSmart()

				await helper.createFolder(convertPath(currentDirectory + "/" + path))
			},
			async rmdir(path) {
				console.log("REMOVE DIR", path)
				await enableSmart()

				await helper.deleteFolder(convertPath(currentDirectory + "/" + path))
			},
			async rename(fileName, newName) {
				console.log("RENAME", fileName, newName)
				await enableSmart()

				let oldFile = convertPath(currentDirectory + "/" + fileName)
				let newFile = convertPath(currentDirectory + "/" + newName)
				await helper.renameFile(oldFile, newFile)
			}
		}
	})
})

ftpServer.on('disconnect', function(data) {
	console.log(`${data.connection.ip} disconnected!`)
})

ftpServer.on('client-error', function(data) {
	console.log(`Client error from ${data.connection.ip}`)
	console.error(data.error)
})

ftpServer.listen()
	.then(() => {
		console.log("FTP server is opened.")
	})

process.on('SIGINT', () => quit())
process.on('SIGTERM', () => quit())

async function quit() {
	console.log("Bye!")

	await helper.disableSmart()
	await ftpServer.close()
	await helper.close()
	process.exit(0)
}

async function enableSmart() {
	let isActive = await helper.checkSmart()
	if(!isActive) await helper.enableSmart()
}

class FileStat {
	constructor(name, type, size, date) {
		this.name = name
		this.type = type
		this.size = size
		this.atime = isNaN(date) ? null : date
		this.mtime = isNaN(date) ? null : date

		this._isDirectory = type === 'd'
	}

	isDirectory() {
		return this._isDirectory
	}

	isFile() {
		return !this._isDirectory
	}

	isSymbolicLink() {
		return false
	}
}