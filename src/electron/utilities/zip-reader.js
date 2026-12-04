// Reads back a zip that holds one file, to check that it was written correctly.
//
// The file is unpacked piece by piece, so the size of the zip doesn't matter.
// AdmZip loads the whole zip into memory, and misreads sizes of 4 GB or more.

const fs = require( 'fs' );
const fsp = fs.promises;
const zlib = require( 'zlib' );
const { Writable } = require( 'stream' );
const { pipeline } = require( 'stream/promises' );
const { withRetries } = require( './retry' );

const endSignature = 0x06054b50;
const zip64LocatorSignature = 0x07064b50;
const zip64EndSignature = 0x06064b50;
const entrySignature = 0x02014b50;
const localSignature = 0x04034b50;

const endBytes = 22;
const zip64LocatorBytes = 20;
const zip64EndBytes = 56;
const entryBytes = 46;
const localBytes = 30;

const damaged = reason => new Error( `The zip is damaged (${reason}).` );

/**
 * Reads part of a file, all of it or not at all.
 *
 * @returns {Promise<Buffer>}
 *
 * @param {fs.promises.FileHandle} file The file.
 * @param {number} position Where to start.
 * @param {number} length How much to read.
 */
async function readExactly( file, position, length ) {
    const { bytesRead, buffer } = position >= 0 ? await file.read( Buffer.alloc( length ), 0, length, position ) : { bytesRead: -1 };
    if ( bytesRead !== length ) {
        throw damaged( 'it ends too soon' );
    }
    return buffer;
}

/**
 * Finds the zip's list of entries. The zip must not have a comment; Nag's don't.
 *
 * @returns {Promise<{ count: number, size: number, offset: number }>} How many entries there are, and where the list is.
 *
 * @param {fs.promises.FileHandle} file The zip.
 */
async function findEntryList( file ) {
    const endPosition = ( await file.stat() ).size - endBytes;
    const end = await readExactly( file, endPosition, endBytes );
    if ( end.readUInt32LE( 0 ) !== endSignature ) {
        throw damaged( 'its end is missing' );
    }

    // Big zips have a second, bigger version of the same information.
    if ( endPosition >= zip64LocatorBytes ) {
        const locator = await readExactly( file, endPosition - zip64LocatorBytes, zip64LocatorBytes );
        if ( locator.readUInt32LE( 0 ) === zip64LocatorSignature ) {
            const big = await readExactly( file, Number( locator.readBigUInt64LE( 8 ) ), zip64EndBytes );
            if ( big.readUInt32LE( 0 ) !== zip64EndSignature ) {
                throw damaged( 'its end is missing' );
            }
            return { count: Number( big.readBigUInt64LE( 32 ) ), size: Number( big.readBigUInt64LE( 40 ) ), offset: Number( big.readBigUInt64LE( 48 ) ) };
        }
    }

    return { count: end.readUInt16LE( 10 ), size: end.readUInt32LE( 12 ), offset: end.readUInt32LE( 16 ) };
}

/**
 * Reads the zip's list of entries, which must have exactly one.
 *
 * @returns {Promise<{ name: string, method: number, crc: number, compressedSize: number, size: number, offset: number }>}
 *
 * @param {fs.promises.FileHandle} file The zip.
 */
async function readOnlyEntry( file ) {
    const list = await findEntryList( file );
    if ( list.count !== 1 ) {
        throw new Error( `The zip has ${list.count} files in it instead of one.` );
    }
    if ( list.size < entryBytes || list.size > 1024 * 1024 ) {
        throw damaged( 'its file list is wrong' );
    }

    const data = await readExactly( file, list.offset, list.size );
    if ( data.readUInt32LE( 0 ) !== entrySignature ) {
        throw damaged( 'its file list is missing' );
    }

    const nameEnd = entryBytes + data.readUInt16LE( 28 );
    const extraEnd = nameEnd + data.readUInt16LE( 30 );
    if ( extraEnd > data.length ) {
        throw damaged( 'its file list is wrong' );
    }

    const entry = {
        name: data.toString( 'utf-8', entryBytes, nameEnd ),
        method: data.readUInt16LE( 10 ),
        crc: data.readUInt32LE( 16 ),
        compressedSize: data.readUInt32LE( 20 ),
        size: data.readUInt32LE( 24 ),
        offset: data.readUInt32LE( 42 ),
    };

    // Values that don't fit in 32 bits are in an extra field, in this order.
    for ( let at = nameEnd; at + 4 <= extraEnd; at += 4 + data.readUInt16LE( at + 2 ) ) {
        if ( data.readUInt16LE( at ) === 1 ) {
            let next = at + 4;
            for ( const key of [ 'size', 'compressedSize', 'offset' ] ) {
                if ( entry[ key ] === 0xffffffff ) {
                    if ( next + 8 > extraEnd ) {
                        throw damaged( 'its file list is wrong' );
                    }
                    entry[ key ] = Number( data.readBigUInt64LE( next ) );
                    next += 8;
                }
            }
            break;
        }
    }

    return entry;
}

/**
 * Unpacks the one file in a zip, without saving it, and checks it against the
 * checksum in the zip.
 *
 * @returns {Promise<{ name: string, size: number, crc: number }>} The file's name, and the size and CRC-32 of what was unpacked.
 *
 * @param {string} zipPath The full path to the zip.
 * @param {(bytesRead: number) => void} [onRead] Called as the file is unpacked, with how much has been.
 */
async function readBackZip( zipPath, onRead = () => { } ) {
    const file = await withRetries( () => fsp.open( zipPath, 'r' ) );
    try {
        const entry = await readOnlyEntry( file );

        const local = await readExactly( file, entry.offset, localBytes );
        if ( local.readUInt32LE( 0 ) !== localSignature ) {
            throw damaged( 'the file in it is missing' );
        }
        const start = entry.offset + localBytes + local.readUInt16LE( 26 ) + local.readUInt16LE( 28 );

        if ( entry.method !== 0 && entry.method !== 8 ) {
            throw new Error( `The zip uses a compression method Nag can't check (${entry.method}).` );
        }

        let size = 0;
        let crc = 0;
        if ( entry.compressedSize > 0 ) {
            const steps = [ file.createReadStream( { start, end: start + entry.compressedSize - 1, autoClose: false, highWaterMark: 256 * 1024 } ) ];
            if ( entry.method === 8 ) {
                steps.push( zlib.createInflateRaw() );
            }
            steps.push( new Writable( {
                write( chunk, encoding, callback ) {
                    crc = zlib.crc32( chunk, crc );
                    size += chunk.length;
                    onRead( size );
                    callback();
                },
            } ) );
            try {
                await pipeline( steps );
            } catch ( error ) {
                throw `${error?.code}`.startsWith( 'Z_' ) ? damaged( error.message ) : error;
            }
        }

        if ( size !== entry.size || ( crc >>> 0 ) !== entry.crc ) {
            throw damaged( 'the file in it has changed' );
        }

        return { name: entry.name, size, crc: crc >>> 0 };
    } finally {
        await file.close().catch( () => { } );
    }
}

module.exports = { readBackZip };
