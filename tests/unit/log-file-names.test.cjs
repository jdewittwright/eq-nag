// Tests for working out the character and server from a log file's name.
const path = require( 'path' );

const { check, finish, abort } = require( '../lib/report.cjs' );

const appDir = path.resolve( __dirname, '../..' );

try {
    const { parseLogFileName } = require( path.join( appDir, 'src/electron/utilities/log-file-names.js' ) );

    const is = ( name, file, expected ) => {
        const got = parseLogFileName( file );
        const ok = expected == null
            ? got == null
            : got != null && got.character === expected.character && got.server === expected.server && got.kind === expected.kind;
        check( name, ok, JSON.stringify( got ) );
    };

    // --== Logs ==--
    is( 'A Daybreak log', 'eqlog_Greggs_frostreaver.txt', { character: 'Greggs', server: 'frostreaver', kind: 'daybreak' } );
    is( 'A full Windows path', 'C:\\Users\\Public\\Daybreak Game Company\\Installed Games\\EverQuest\\Logs\\eqlog_Greggs_frostreaver.txt', { character: 'Greggs', server: 'frostreaver', kind: 'daybreak' } );
    is( 'A path with forward slashes', 'C:/EverQuest/Logs/eqlog_Greggs_frostreaver.txt', { character: 'Greggs', server: 'frostreaver', kind: 'daybreak' } );
    is( 'Upper case in the server name', 'eqlog_Greggs_Frostreaver.txt', { character: 'Greggs', server: 'Frostreaver', kind: 'daybreak' } );
    is( 'A three-letter character name', 'eqlog_Abc_frostreaver.txt', { character: 'Abc', server: 'frostreaver', kind: 'daybreak' } );
    is( 'A P99 log', 'eqlog_Greggs_P1999Green.txt', { character: 'Greggs', server: 'Green', kind: 'p99' } );
    is( 'A project1999 log', 'eqlog_Greggs_project1999.txt', { character: 'Greggs', server: 'project1999', kind: 'p99' } );
    is( 'A Project Quarm log', 'eqlog_Greggs_pq.proj.txt', { character: 'Greggs', server: 'pq.proj', kind: 'takp' } );
    is( 'A THJ log', 'eqlog_Greggs_thj.txt', { character: 'Greggs', server: 'thj', kind: 'thj' } );

    // --== Not logs ==--
    is( 'A log backup pending file', 'eqlog_Greggs_frostreaver_1795910400_pending.txt', null );
    is( 'A log backup pending file in a full path', 'C:\\EverQuest\\Logs\\eqlog_Greggs_frostreaver_1795910400_pending.txt', null );
    is( 'The old backup\'s archive file', 'archive_eqlog_Greggs_frostreaver.txt', null );
    is( 'The old backup\'s archive file in a full path', 'C:\\EverQuest\\Logs\\archive_eqlog_Greggs_frostreaver.txt', null );
    is( 'The old scheduled backup\'s leftover file', '-20261127_41761056archive_eqlog_Greggs_frostreaver.txt', null );
    is( 'A log archive zip', 'eqlog_Greggs_frostreaver_1795910400_archived.zip', null );
    is( 'Digits in the character name', 'eqlog_Greggs2_frostreaver.txt', null );
    is( 'An extra underscore in the server name', 'eqlog_Greggs_frost_reaver.txt', null );
    is( 'No server', 'eqlog_Greggs.txt', null );
    is( 'Another extension', 'eqlog_Greggs_frostreaver.txt.bak', null );
    is( 'Another text file', 'dbg.txt', null );
    is( 'Nothing', '', null );
    is( 'Not a string', undefined, null );

} catch ( error ) {
    abort( error );
}

finish();
