// Tests for FileMonitor following a log when it's renamed, as a log backup does.
// Everything happens in a temporary folder. Electron is replaced with a small stub.
const Module = require( 'module' );
const fs = require( 'fs' );
const os = require( 'os' );
const path = require( 'path' );

const { check, finish, abort } = require( '../lib/report.cjs' );

const appDir = path.resolve( __dirname, '../..' );
const tmp = fs.mkdtempSync( path.join( os.tmpdir(), 'nag-file-monitor-' ) );

// Short read delays, so the tests run quickly.
const electronStub = {
    ipcRenderer: {
        send() { },
        invoke: () => Promise.resolve( { readDelayMs: 20, readErrorDelayMs: 50, flushDelayMs: 100 } ),
    },
};
const load = Module._load;
Module._load = function ( r, ...a ) {
    if ( r === 'electron' ) return electronStub;
    return load.call( this, r, ...a );
};

const FileMonitor = require( path.join( appDir, 'src/electron/utilities/file-monitor.js' ) );

const sleep = ms => new Promise( r => setTimeout( r, ms ) );
const file = n => path.join( tmp, n );

/** Log lines that say test <from> to test <to>, the way EverQuest writes them. */
const said = ( from, to ) => {
    let text = '';
    for ( let n = from; n <= to; n++ ) {
        text += `[Tue Dec 01 12:00:00 2026] You say, 'test ${n}'\r\n`;
    }
    return text;
};

/** The numbers of the test lines received, in order. */
const numbers = lines => lines.map( l => /'test (\d+)'/.exec( l )?.[ 1 ] ).filter( n => n != null ).map( Number );
const range = ( from, to ) => Array.from( { length: to - from + 1 }, ( _, i ) => from + i );
const same = ( a, b ) => a.length === b.length && a.every( ( v, i ) => v === b[ i ] );

/** Waits until the condition is true, or the time runs out. */
const waitFor = async ( condition, ms = 4000 ) => {
    const end = Date.now() + ms;
    while ( Date.now() < end ) {
        if ( condition() ) return true;
        await sleep( 20 );
    }
    return condition();
};

/** Starts a FileMonitor on the log and collects every line it passes on. */
const watch = ( logPath ) => {
    const got = [];
    const monitor = new FileMonitor( logPath );
    const done = monitor.monitorLines( lines => got.push( ...lines ), 0 );
    return { monitor, got, done };
};

( async () => {

    // --== Following a log ==--
    const log = file( 'eqlog_Testchar_testserver.txt' );
    fs.writeFileSync( log, said( 1, 3 ) );
    const a = watch( log );

    await waitFor( () => a.got.length >= 3 );
    fs.appendFileSync( log, said( 4, 5 ) );
    await waitFor( () => a.got.length >= 5 );
    check( 'New lines in the log are passed on', same( numbers( a.got ), range( 1, 5 ) ), numbers( a.got ).join( ',' ) );

    // --== Renamed log ==--
    // Lines written just before the rename, with no check in between, are the
    // ones the monitor used to skip.
    fs.appendFileSync( log, said( 6, 8 ) );
    fs.renameSync( log, file( 'pending-1.txt' ) );
    check( 'The log can be renamed while the monitor has it open', fs.existsSync( file( 'pending-1.txt' ) ) );

    await sleep( 150 );
    fs.writeFileSync( log, said( 9, 10 ) );
    await waitFor( () => a.got.length >= 10 );
    await sleep( 150 );
    check( 'Lines written just before a rename are still passed on', numbers( a.got ).includes( 6 ) && numbers( a.got ).includes( 8 ), numbers( a.got ).join( ',' ) );
    check( 'After a rename, the new log is followed from its start', same( numbers( a.got ), range( 1, 10 ) ), numbers( a.got ).join( ',' ) );

    fs.appendFileSync( log, said( 11, 12 ) );
    await waitFor( () => a.got.length >= 12 );
    check( 'The new log keeps being followed', same( numbers( a.got ), range( 1, 12 ) ), numbers( a.got ).join( ',' ) );

    fs.unlinkSync( file( 'pending-1.txt' ) );
    check( 'The renamed log can be deleted afterwards', !fs.existsSync( file( 'pending-1.txt' ) ) );

    // --== Stopping ==--
    const position = await a.monitor.stopMonitoringLogFile();
    await a.done;
    check( 'Stopping gives the read position in the new log', position === fs.statSync( log ).size, `${position} of ${fs.statSync( log ).size}` );

    // --== Small log replaced by a bigger one ==--
    // The new log is bigger than the old one before the monitor's next check.
    // The monitor used to keep its old position and skip the start of the new log.
    const small = file( 'eqlog_Smallchar_testserver.txt' );
    fs.writeFileSync( small, said( 1, 1 ) );
    const b = watch( small );
    await waitFor( () => b.got.length >= 1 );

    fs.renameSync( small, file( 'pending-2.txt' ) );
    fs.writeFileSync( small, said( 2, 6 ) );
    await waitFor( () => b.got.length >= 6 );
    await sleep( 150 );
    check( 'A small log replaced by a bigger one is followed from its start', same( numbers( b.got ), range( 1, 6 ) ), numbers( b.got ).join( ',' ) );

    // --== Emptied in place ==--
    // The same file emptied, not replaced. The size check still handles this.
    fs.truncateSync( small, 0 );
    await sleep( 150 );
    fs.appendFileSync( small, said( 7, 8 ) );
    await waitFor( () => b.got.length >= 8, 3000 );
    check( 'A log emptied in place is followed from its start', same( numbers( b.got ), range( 1, 8 ) ), numbers( b.got ).join( ',' ) );

    await b.monitor.stopMonitoringLogFile();
    await b.done;

    // --== Missing log ==--
    // After a backup there's no log until EverQuest writes its next line.
    const stopped = monitor => Promise.race( [ monitor.stopMonitoringLogFile(), sleep( 2000 ).then( () => 'timed out' ) ] );

    const gone = file( 'eqlog_Gonechar_testserver.txt' );
    fs.writeFileSync( gone, said( 1, 2 ) );
    const c = watch( gone );
    await waitFor( () => c.got.length >= 2 );
    fs.renameSync( gone, file( 'pending-3.txt' ) );
    await sleep( 150 );
    const gonePosition = await stopped( c.monitor );
    check( 'The monitor can be stopped while the log is missing', gonePosition === 0, gonePosition );

    // Chromium can limit a window's timers to one a second. Waiting for the new
    // log shouldn't take many of them.
    const slow = file( 'eqlog_Slowchar_testserver.txt' );
    fs.writeFileSync( slow, said( 1, 2 ) );
    const e = watch( slow );
    await waitFor( () => e.got.length >= 2 );
    const realSetTimeout = global.setTimeout;
    fs.renameSync( slow, file( 'pending-4.txt' ) );
    await sleep( 150 );
    global.setTimeout = ( fn, ms, ...args ) => realSetTimeout( fn, Math.max( ms ?? 0, 1000 ), ...args );
    await new Promise( r => realSetTimeout( r, 600 ) );
    fs.writeFileSync( slow, said( 3, 4 ) );
    const written = Date.now();
    while ( e.got.length < 4 && Date.now() - written < 12000 ) await new Promise( r => realSetTimeout( r, 20 ) );
    const took = Date.now() - written;
    global.setTimeout = realSetTimeout;
    check( 'A new log is picked up quickly, even with slow timers', same( numbers( e.got ), range( 1, 4 ) ) && took < 4000, `${took} ms` );
    await stopped( e.monitor );

    // --== The same log comes back ==--
    // Its old lines mustn't fire their triggers again.
    const back = file( 'eqlog_Backchar_testserver.txt' );
    fs.writeFileSync( back, said( 1, 5 ) );
    const f = watch( back );
    await waitFor( () => f.got.length >= 5 );
    fs.renameSync( back, file( 'away.txt' ) );
    await sleep( 400 );
    fs.appendFileSync( file( 'away.txt' ), said( 6, 7 ) );
    fs.renameSync( file( 'away.txt' ), back );
    await waitFor( () => f.got.length >= 7 );
    fs.appendFileSync( back, said( 8, 8 ) );
    await waitFor( () => f.got.length >= 8 );
    await sleep( 150 );
    check( 'A log that goes missing and comes back carries on where it was', same( numbers( f.got ), range( 1, 8 ) ), numbers( f.got ).join( ',' ) );

    // Windows can't say anything about the log for a moment.
    const realStat = fs.promises.stat;
    const failStat = code => fs.promises.stat = ( p, ...rest ) => p === back ? Promise.reject( Object.assign( new Error( code ), { code } ) ) : realStat( p, ...rest );
    failStat( 'EBUSY' );
    await sleep( 150 );
    fs.promises.stat = realStat;
    fs.appendFileSync( back, said( 9, 9 ) );
    await waitFor( () => f.got.length >= 9 );
    await sleep( 150 );
    check( 'A log that\'s busy for a moment isn\'t read again', same( numbers( f.got ), range( 1, 9 ) ), numbers( f.got ).join( ',' ) );

    // A different log takes its place while it's missing.
    failStat( 'ENOENT' );
    await sleep( 400 );
    fs.unlinkSync( back );
    fs.writeFileSync( back, said( 10, 30 ) );
    fs.promises.stat = realStat;
    await waitFor( () => f.got.length >= 30 );
    await sleep( 150 );
    check( 'A different log in its place is followed from its start, even if it\'s longer', same( numbers( f.got ), range( 1, 30 ) ), numbers( f.got ).join( ',' ) );

    failStat( 'EBUSY' );
    await sleep( 100 );
    const busyPosition = await stopped( f.monitor );
    fs.promises.stat = realStat;
    check( 'The monitor can be stopped while the log is busy', busyPosition === fs.statSync( back ).size, busyPosition );

    const late = file( 'eqlog_Latechar_testserver.txt' );
    const d = watch( late );
    // Longer than it takes to give up after repeated errors.
    await sleep( 600 );
    fs.writeFileSync( late, said( 1, 3 ) );
    await waitFor( () => d.got.length >= 3 );
    check( 'A log that doesn\'t exist yet is followed from its start', same( numbers( d.got ), range( 1, 3 ) ), numbers( d.got ).join( ',' ) );
    await stopped( d.monitor );

    const never = watch( file( 'eqlog_Neverchar_testserver.txt' ) );
    await sleep( 100 );
    const neverPosition = await stopped( never.monitor );
    check( 'The monitor can be stopped before the log exists', neverPosition === 0, neverPosition );

    try { fs.rmSync( tmp, { recursive: true, force: true } ); } catch { }
    finish();

} )().catch( error => {
    try { fs.rmSync( tmp, { recursive: true, force: true } ); } catch { }
    abort( error );
} );
