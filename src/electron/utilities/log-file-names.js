// Works out the character and server from an EverQuest log file's name.
//
// Character and server names are letters only, so the patterns allow no
// underscores or digits there. That keeps out files that only look like logs,
// such as the old backup's archive_eqlog_Name_server.txt and a log backup's
// eqlog_Name_server_<seconds>_pending.txt. Each pattern is anchored at the start
// of the file name, since some callers pass a full path.

/**
 * @typedef {'daybreak' | 'p99' | 'takp' | 'thj'} LogFileKind
 *
 * @typedef {object} LogFileName
 * @property {string} character The character name, as it is in the file name.
 * @property {string} server The server part of the file name, for example
 *  `frostreaver`, `Green` (from `P1999Green`), `project1999` or `pq.proj`.
 * @property {LogFileKind} kind Which kind of server the log is from.
 */

const start = String.raw`(?:^|[\\/])eqlog_(?<Character>[A-Za-z]+)_`;

/** The more specific patterns come first; the first match wins. */
const patterns = Object.freeze( [
    // eqlog_Name_thj.txt (The Heroes Journey, which has shut down)
    { kind: 'thj', regex: new RegExp( `${start}(?<Server>thj)\\.txt$`, 'i' ) },
    // eqlog_Name_P1999Green.txt
    { kind: 'p99', regex: new RegExp( `${start}P1999(?<Server>[A-Za-z]*)\\.txt$`, 'i' ) },
    // eqlog_Name_project1999.txt
    { kind: 'p99', regex: new RegExp( `${start}(?<Server>project1999)\\.txt$`, 'i' ) },
    // eqlog_Name_pq.proj.txt (Project Quarm)
    { kind: 'takp', regex: new RegExp( `${start}(?<Server>pq\\.proj)\\.txt$`, 'i' ) },
    // eqlog_Name_server.txt (Daybreak's servers)
    { kind: 'daybreak', regex: new RegExp( `${start}(?<Server>[A-Za-z]+)\\.txt$`, 'i' ) },
] );

/**
 * Returns the character and server from an EverQuest log file's name or path,
 * or null if it isn't a log file name.
 *
 * @returns {LogFileName | null}
 *
 * @param {string} filePath The file name, or its full path.
 */
function parseLogFileName( filePath ) {
    if ( typeof filePath !== 'string' ) {
        return null;
    }

    for ( const { kind, regex } of patterns ) {
        const match = regex.exec( filePath );
        if ( match?.groups?.Character != null && match.groups.Server != null ) {
            return { character: match.groups.Character, server: match.groups.Server, kind };
        }
    }

    return null;
}

module.exports = { parseLogFileName };
