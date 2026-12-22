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

module.exports = FileStat