
const fs = require('fs');
const { ipcRenderer } = require( 'electron' );
// const { sendMsg, sendException } = require( './thread-comms' );
const ThreadUtilities = require( './threading' );
const { nagLog } = require( './nag-console' );
const fsp = fs.promises;
const chunkSize = 1024 * 1024 * 384; // Max chunk possible is 512MB, but we'll use 384MB to be safe.
const maxReadErrors = 5;
// Set a maximum read size of 5500 lines.
const lineReadLengthLimit = 22000;
const averageLineLength = 100;
const maxReadSize = lineReadLengthLimit * averageLineLength;

/** How often to look for a log that's missing, for example after a log backup. */
const missingLogDelayMs = 250;

let readDelayMs = 200;
let readErrorDelayMs = 1000;
let flushDelayMs = 1000;
let flushCount = Math.ceil( flushDelayMs / readDelayMs );

/**
 * 
 * @param {string|{label: string,message: string,payload: any|undefined}} msg 
 * @param  {...any} args 
 */
const sendLog = ( msg, ...args ) => {
    ipcRenderer.send( 'console:message', msg );
}

const sendException = ( error ) => {
    ipcRenderer.send( 'app:log:exception', error );
}

class FileMonitor {

    #readErrorCount = 0;
    #monitoring = false;
    #stopMonitor = false;
    /** @type {{ ino: bigint, dev: bigint } | null} The file that was last opened, to recognize it if it goes missing and comes back. */
    #openedFile = null;
    /** @type {(position: number) => void} */
    #onStopped = null;

    /**
     * 
     * @param {string} filePath 
     */
    constructor( filePath ) {
        this.filePath = filePath;

        ipcRenderer
            .invoke( 'settings:get', { key: 'fileReadDelays', subscribe: true } )
            .then( data => {
                readDelayMs = data.readDelayMs ?? readDelayMs;
                readErrorDelayMs = data.readErrorDelayMs ?? readErrorDelayMs;
                flushDelayMs = data.flushDelayMs ?? flushDelayMs;
                flushCount = Math.ceil( flushDelayMs / readDelayMs );
            } );
        
    }









    
    /**
     * Function to read all lines from a file.
     * 
     * @param {fs.promises.FileHandle} file The file to read from.
     * @param {(lines: string[], bytesRead: number, totalBytes: number) => void} onChunkRead The function to call when a chunk of lines is read.
     * @param {number} position The position to start reading from.
     * @param {string} danglyBits Any dangling bits from the previous read.
     * @param {(value: any) => void} resolve The function to call when the operation is complete.
     * @param {(reason: any) => void} reject The function to call when the operation fails.
     */
    async #doReadLines( file, onChunkRead, position = 0, danglyBits = '', resolve, reject ) {
        try {
            if ( file ) {
                let stats = await file.stat();

                if ( !stats?.isFile() ) {
                    await file.close();

                } else {

                    let data = await file.read( Buffer.alloc( chunkSize ), 0, chunkSize, position );
                    let bytesRead = data.bytesRead;
                    let read = danglyBits + data.buffer.toString( 'utf-8', 0, bytesRead );
                    let lines = read.split( /\r\n|\r|\n/gmi );

                    onChunkRead( lines, position + bytesRead, stats.size );

                    danglyBits = lines.pop() ?? '';

                    sendLog( `Lines: ${lines.length}, Bytes read: ${bytesRead}` );

                    if ( bytesRead < chunkSize ) {
                        await file.close();
                        sendLog( 'File closed' );
                        resolve();

                    } else {
                        // counter++;
                        setImmediate( () => this.#doReadLines( file, onChunkRead, position + bytesRead, danglyBits, resolve, reject ) );

                    }
                }
            }
        } catch (error) {
            reject( error );
        }

    }









    
    /**
     * Function to read all lines from a file.
     * 
     * @returns {() => void} On finished callback.
     * 
     * @param {fs.promises.FileHandle} file The file to read from.
     * @param {(lines: string[], bytesRead: number, totalBytes: number) => void} onChunkRead The function to call when a chunk of lines is read.
     * @param {number} position The position to start reading from.
     * @param {string} danglyBits Any dangling bits from the previous read.
     */
    readLines( file, onChunkRead, position = 0, danglyBits = '' ) {
        return new Promise( ( resolve, reject ) => {
            let resolver = ( value ) => {
                resolve(value);
            };
            let rejector = ( reason ) => {
                reject( reason );
            };
            this.#doReadLines( file, onChunkRead, position, danglyBits, resolver, rejector ).catch( error => {
                reject( error );
            } );
        } );
    }









    
    /**
     * Reads the file stats.
     * 
     * @returns {Promise<fs.Stats>} A promise that resolves with the file stats if the file exists, otherwise undefined.
     */
    async checkFile() {
        try {
            let stats = await fsp.stat( this.filePath );
            if ( stats?.isFile() ) {
                return stats;
            } else {
                return undefined;
            }
        } catch ( error ) {
            return undefined;
        }
    }









    
    /**
     * Checks whether the log path now points to a different file from the one
     * that is open, for example after the log was renamed and EverQuest started a
     * new one.
     *
     * @returns {Promise<boolean>} True if the log is missing, or is a different file from the open one.
     *
     * @param {fs.promises.FileHandle} file The open log file.
     */
    async #logWasReplaced( file ) {
        let pathStats;
        try {
            pathStats = await fsp.stat( this.filePath, { bigint: true } );
        } catch ( error ) {
            // If the log is missing, it was renamed or deleted. Any other error,
            // such as the file being busy, says nothing about that.
            return error?.code === 'ENOENT';
        }

        if ( !pathStats.isFile() ) {
            return true;
        }

        const openStats = await file.stat( { bigint: true } );

        // Some file systems don't give files an ID. Then fall back to the size
        // check in the read loop, which catches a new log once it's smaller than
        // the read position.
        if ( pathStats.ino === 0n || openStats.ino === 0n ) {
            return false;
        }

        return pathStats.ino !== openStats.ino || pathStats.dev !== openStats.dev;
    }










    /**
     * Checks whether a file that was just opened is the one that was open before.
     * A log can go missing and come back, for example on a network drive.
     *
     * @returns {Promise<'same' | 'different' | 'unknown'>}
     *
     * @param {fs.promises.FileHandle} file The file that was just opened.
     * @param {number} position How far the earlier file was read. A shorter file is a different one.
     */
    async #compareWithLastOpened( file, position ) {
        const { ino, dev, size } = await file.stat( { bigint: true } );
        const last = this.#openedFile;
        this.#openedFile = { ino, dev };

        // Some file systems don't give files an ID.
        if ( last === null || last.ino === 0n || ino === 0n ) {
            return 'unknown';
        }
        return ino === last.ino && dev === last.dev && size >= BigInt( position ) ? 'same' : 'different';
    }










    /**
     * Waits for the log file to exist, and then resolves the promise with the file stats.
     * 
     * @returns {Promise<fs.Stats>} A promise that resolves when the file exists.
     */
    waitForLogFile() {

        let p = new Promise( async ( resolve, reject ) => {
            let stats = await this.checkFile();
            if ( stats ) {
                resolve( stats );
            } else {
                let interval = setInterval( async () => {
                    let stats = await this.checkFile();
                    if ( stats ) {
                        clearInterval( interval );
                        resolve( stats );
                    }
                }, 1000 );
            }
        } );

        return p;
    }









    
    /**
     * Waits for the log file to exist, or for monitoring to be stopped. After a
     * log backup the log stays missing until EverQuest writes its next line,
     * which can be days for a character that isn't logged in.
     *
     * @returns {Promise<boolean>} True if the log exists, false if monitoring was stopped first.
     */
    async #waitForLogFileOrStop() {
        while ( !await this.checkFile() ) {
            if ( this.#stopMonitor ) {
                return false;
            }
            await new Promise( resolve => setTimeout( resolve, missingLogDelayMs ) );
        }
        return true;
    }









    
    /**
     * Stops monitoring the log file and returns the position of the last read line.
     * 
     * @returns {Promise<number>} On finished callback.
     */
    stopMonitoringLogFile() {
        return new Promise( ( resolve, reject ) => {
            if ( this.#monitoring ) {
                this.#stopMonitor = true;
                this.#onStopped = ( position ) => {
                    this.#stopMonitor = false;
                    resolve( position );
                };
            } else {
                resolve();
            }
        } );
    }









    
    /**
     * 
     * @param {(lines: string[]) => boolean} onChunkRead The function to call when a chunk of lines is read, if it returns true the operation will continue.
     * @param {(value: any) => void} resolve The function to call when the operation is complete.
     * @param {(reason: any) => void} reject The function to call when the operation fails.
     * @param {number} position The position to start reading from.
     * @param {string} danglyBits Any dangling bits from the previous read.
     * @param {number} bytesRead The number of bytes read so far.
     */
    async #doBackfind( onChunkRead, resolve, reject, position = null, danglyBits = '', bytesRead = 0 ) {
        
        /** @type {fs.promises.FileHandle} */
        let file;

        try {

            let stats = await this.waitForLogFile();
            file = await fsp.open( this.filePath, 'r' );

            const parse = async () => {
                
                let myChunkSize = stats.size < chunkSize ? stats.size : chunkSize;
                position = ( position === null || position === undefined ) ? stats.size : position;
                let start = stats.size - myChunkSize - bytesRead;

                if ( start < 0 ) {
                    start = 0;
                    myChunkSize = stats.size - bytesRead;
                }

                let data = await file.read( Buffer.alloc( myChunkSize ), 0, myChunkSize, start );
                bytesRead += data.bytesRead;
                let read = data.buffer.toString( 'utf-8', 0, bytesRead );
                let lines = read.split( /\r\n|\r|\n/gmi );

                if ( position < stats.size ) {
                    lines[ lines.length - 1 ] += danglyBits;
                }
                danglyBits = lines.shift() ?? '';

                let moreToRead = onChunkRead( lines );

                position -= data.bytesRead;

                if ( moreToRead && position > 0 ) {
                    this.#readErrorCount = 0;
                    setTimeout( () => parse(), readDelayMs );
                } else {
                    await file.close();
                    sendLog( 'Backfind finished.' );
                    resolve();
                }
            };
            setTimeout( () => parse(), readDelayMs );


        } catch ( error ) {
            sendException( {
                label: 'LogMonitor.Backfind',
                message: `${error}`,
                payload: error,
            } );

            if ( file ) {
                await file.close();
            }

            this.#readErrorCount++;
            if ( this.#readErrorCount >= maxReadErrors ) {
                this.#monitoring = false;
                reject( error );
            } else {
                setTimeout( () => this.#doBackfind( onChunkRead, resolve, reject, position, danglyBits, bytesRead ), readErrorDelayMs );
            }
        }
    }









    
    /**
     * 
     * @param {(lines: string[]) => boolean} onChunkRead The function to call when a chunk of lines is read, if it returns true, the operation will continue.
     */
    backfind( onChunkRead ) {
        return new Promise( ( resolve, reject ) => {
            let resolver = ( value ) => {
                resolve( value );
            };
            let rejector = ( reason ) => {
                reject( reason );
            };
            this.#doBackfind( onChunkRead, resolver, rejector ).catch( error => {
                reject( error );
            } );
        } );
    }









    
    /**
     * Function to monitor new lines from a file.
     * 
     * @param {(lines: string[]) => void} onChunkRead The function to call when a chunk of lines is read.
     * @param {(value: any) => void} resolve The function to call when the operation is complete.
     * @param {(reason: any) => void} reject The function to call when the operation fails.
     * @param {number} position The position to start reading from.
     * @param {string[]} prevLines The previous lines read.
     */
    async #doMonitorLines( onChunkRead, resolve, reject, position = 0, prevLines = [] ) {

        // Ensure prevLines is an array.
        if ( !Array.isArray( prevLines ) ) {
            prevLines = [];
        }

        /** @type {fs.promises.FileHandle} */
        let file;

        try {

            /**
             * Ends the monitoring after stopMonitoringLogFile was called.
             */
            const finishStop = async () => {
                await file?.close();
                file = null;
                this.#monitoring = false;

                if ( this.#onStopped ) {
                    this.#onStopped( position );
                }

                resolve();
            };

            /**
             * Opens the log, after waiting for it if it's missing. A new log is
             * read from its start. The same log carries on where it was.
             *
             * @returns {Promise<boolean>} False if monitoring was stopped first.
             *
             * @param {boolean} [wasReplaced] True if the log is already known to be missing or different.
             */
            const openLog = async ( wasReplaced = false ) => {
                const wasMissing = wasReplaced || !await this.checkFile();

                if ( wasMissing && !await this.#waitForLogFileOrStop() ) {
                    // Whoever carries on from here later will find a new log.
                    position = 0;
                    prevLines = [];
                    await finishStop();
                    return false;
                }

                file = await fsp.open( this.filePath, 'r' );

                const compared = await this.#compareWithLastOpened( file, position );
                if ( compared === 'different' || ( compared === 'unknown' && wasMissing ) ) {
                    position = 0;
                    prevLines = [];
                }
                return true;
            };

            let stats;
            if ( !await openLog() ) {
                return;
            }

            let emptyReadCount = 0;
            let readCount = 0;

            /**
             * Splits text read from the log into lines and passes on the complete ones.
             *
             * @param {string} read The text read from the log.
             */
            const handleText = ( read ) => {
                let lines = read.split( /\r\n|\r|\n/gmi ).filter( l => l?.length > 0 );

                if ( lines.length > 0 ) {

                    if ( !lines[ 0 ].match( /^\[(.*?)\]\s*/i ) ) {
                        if ( prevLines?.length > 0 ) {
                            // If the first line is incomplete, append it to the last line of the previous read.
                            lines[ 0 ] = prevLines[ prevLines.length - 1 ] + lines[ 0 ];
                        } else {
                            // If there are no previous lines, we ignore the first line.
                            lines.shift();
                        }
                    }

                    let incompleteLine = undefined;
                    if ( lines.length > 0 && !lines[ lines.length - 1 ].match( /^\[(.*?)\]\s*/i ) ) {
                        // If the last line is incomplete, we ignore it for now.
                        incompleteLine = lines.pop();
                    }

                    onChunkRead( lines );

                    if ( incompleteLine ) {
                        // If there was an incomplete line, we add it to the prevLines array.  This will be prepended to the next read's first line.
                        lines.push( incompleteLine );
                        incompleteLine = undefined;
                    }
                    prevLines = lines;

                    readCount = 0;
                    emptyReadCount = 0;
                }
            };

            /**
             * Reads whatever is left of the open file after the log was replaced,
             * so triggers on its last lines still fire.
             */
            const finishOldFile = async () => {
                const remaining = Number( ( await file.stat() ).size ) - position;
                if ( remaining > 0 && remaining <= maxReadSize ) {
                    const data = await file.read( Buffer.alloc( remaining ), 0, remaining, position );
                    position += data.bytesRead;
                    handleText( data.buffer.toString( 'utf-8', 0, data.bytesRead ) );
                }
            };

            /**
             * Handles an error while reading, retrying until there have been too many.
             *
             * @param {any} error The error.
             */
            const onReadError = async ( error ) => {
                sendException( {
                    label: 'LogMonitor.MonitorLines',
                    message: `${error}`,
                    payload: error,
                } );

                if ( file ) {
                    await file.close().catch( () => { } );
                }

                this.#readErrorCount++;
                if ( this.#readErrorCount >= maxReadErrors ) {
                    this.#monitoring = false;
                    reject( error );
                } else {
                    setTimeout( () => this.#doMonitorLines( onChunkRead, resolve, reject, position, prevLines ), readErrorDelayMs );
                }
            };

            const parse = async () => {

                try {
                    if ( await this.#logWasReplaced( file ) ) {
                        // The log was renamed or deleted, for example by a log
                        // backup. Finish the old file, then follow the new log
                        // from its start once EverQuest creates it.
                        await finishOldFile();
                        sendLog( `File Monitor > ${this.filePath} was replaced, waiting for the new log file.` );

                        // Closed before waiting, so the old file isn't held open.
                        await file.close();
                        file = null;

                        if ( !await openLog( true ) ) {
                            return;
                        }

                        setTimeout( () => parse(), readDelayMs );
                        return;
                    }
                } catch ( error ) {
                    await onReadError( error );
                    return;
                }

                stats = await this.checkFile();

                if ( !stats ) {
                    // The log went missing since the check above, or can't be
                    // checked right now; the next check handles it.
                    if ( this.#stopMonitor ) {
                        await finishStop();
                        return;
                    }
                    setTimeout( () => parse(), readDelayMs );
                    return;
                }

                if ( stats.size < position ) {
                    sendLog( `File Monitor > ${this.filePath} exists, resetting read position.` );

                    this.#readErrorCount++;
                    position = 0;

                    stats = await this.waitForLogFile();
                    file?.close();
                    file = await fsp.open( this.filePath, 'r' );

                    setTimeout( () => parse(), readDelayMs );
                    return;
                }

                const readSize = stats.size - position;
                if ( readSize > 0 && readSize < 26 ) {
                    sendLog( {
                        label: 'File Monitor',
                        message: `File size is too small: ${readSize} bytes.`,
                        payload: { readSize, position, stats },
                    } );
                    setTimeout( () => parse(), readDelayMs );
                    return;
                } else if ( readSize > maxReadSize ) {
                    sendLog( {
                        label: 'File Monitor',
                        message: `Read size is too large: ${readSize} bytes.`,
                        payload: { readSize, position, stats },
                    } );
                    position = stats.size;
                    setTimeout( () => parse(), readDelayMs );
                    return;
                }

                try {
                    let data = await file.read( Buffer.alloc( readSize ), 0, readSize, position );
                    let bytesRead = data.bytesRead;

                    if ( bytesRead === 0 && readSize > 0 ) {
                        // No data read, try again.
                        nagLog( `No data read, trying again.`, 'File Monitor', { position, readSize, bytesRead } );
                        
                        stats = await this.waitForLogFile();
                        file?.close();
                        file = await fsp.open( this.filePath, 'r' );

                        this.#readErrorCount++;

                        setTimeout( () => parse(), readDelayMs );
                        return;
                    }

                    position += bytesRead;
                    let read = data.buffer.toString( 'utf-8', 0, bytesRead );

                    readCount += 1;
                    if ( read.length === 0 && prevLines.length > 0 ) {
                        emptyReadCount += 1;
                    } else {
                        emptyReadCount = 0;
                    }

                    handleText( read );

                    if ( !this.#stopMonitor ) {
                        this.#readErrorCount = 0;
                        setTimeout( () => parse(), readDelayMs );
    
                    } else {
                        await finishStop();
                    }

                } catch ( error ) {
                    await onReadError( error );
                }

            };

            setTimeout( () => parse(), readDelayMs );

        } catch ( error ) {
            
            sendException( {
                label: 'LogMonitor.MonitorLines',
                message: `${error}`,
                payload: error,
            } );

            if ( file ) {
                await file.close();
            }

            this.#readErrorCount++;
            if ( this.#readErrorCount >= maxReadErrors ) {
                this.#monitoring = false;
                reject( error );
            } else {
                setTimeout( () => this.#doMonitorLines( onChunkRead, resolve, reject, position, prevLines ), readErrorDelayMs );
            }
        }

    }









    
    /**
     * Function to monitor new lines from a file.
     * 
     * @returns {Promise<any>} On finished callback.
     * 
     * @param {(lines: string[]) => void} onChunkRead The function to call when a chunk of lines is read.
     * @param {number} startPosition The position to start reading from.
     */
    monitorLines( onChunkRead, startPosition = 0 ) {
        return new Promise( ( resolve, reject ) => {

            if ( this.#monitoring ) {
                reject( 'Already monitoring file.' );
                sendException( 'Already monitoring file.' );
                return;
            } else {
                this.#monitoring = true;
                // The start position belongs to the log that's there now.
                this.#openedFile = null;
            }

            let resolver = ( value ) => {
                resolve( value );
            };
            let rejector = ( reason ) => {
                reject( reason );
                sendException( reason );
            };
            this.#doMonitorLines( onChunkRead, resolver, rejector, startPosition ).catch( error => {
                this.#monitoring = false;
                reject( error );
                sendException( error );
            } );
        } );
    }










}

module.exports = FileMonitor;