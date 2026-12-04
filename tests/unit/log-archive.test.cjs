// Tests for log backups: the worker that writes the zips, and the main
// process's runner that starts it and collects the results.
// Everything happens in a temporary folder. The utilityProcess is replaced with
// a stand-in that runs the worker's code in this process.
const { EventEmitter } = require( 'events' );
const fs = require( 'fs' );
const os = require( 'os' );
const path = require( 'path' );
const crypto = require( 'crypto' );

const { check, finish, abort } = require( '../lib/report.cjs' );

const appDir = path.resolve( __dirname, '../..' );
const tmp = fs.mkdtempSync( path.join( os.tmpdir(), 'nag-log-archive-' ) );

const AdmZip = require( path.join( appDir, 'node_modules/adm-zip' ) );
const { runJob } = require( path.join( appDir, 'src/electron/threads/log-archive-worker.js' ) );
const { LogArchiver, archiveOutputPath, defaultArchiveFolder } = require( path.join( appDir, 'src/electron/log-archiver.js' ) );

const hash = f => crypto.createHash( 'sha1' ).update( fs.readFileSync( f ) ).digest( 'hex' );
const quiet = { info() { }, warn() { }, error() { } };

/** Makes a folder in the temporary folder. */
const folder = name => {
    const dir = path.join( tmp, name );
    fs.mkdirSync( dir, { recursive: true } );
    return dir;
};

/** Writes a log made of numbered lines. */
const writeLog = ( file, lines ) => {
    let text = '';
    for ( let n = 1; n <= lines; n++ ) {
        text += `[Tue Dec 01 12:00:00 2026] You say, 'line ${n}'\r\n`;
    }
    fs.writeFileSync( file, text );
    return file;
};

/** Runs a job in this process and collects the messages. */
const run = async ( archives ) => {
    const sent = [];
    await runJob( { jobId: 'job-1', archives }, m => sent.push( m ) );
    return sent;
};

/** The text of the one entry in a zip. */
const zipText = zip => new AdmZip( zip ).getEntries()[ 0 ].getData();

/**
 * A stand-in for utilityProcess.fork: runs the worker's code in this process.
 * `crashAfter` ends the "process" after that many archives, as a crash would.
 */
const fakeFork = ( { crashAfter = null, started = [], live = { now: 0, most: 0 } } = {} ) => ( modulePath, args, options ) => {
    const child = new EventEmitter();
    let exited = false;
    const exit = code => {
        if ( !exited ) {
            exited = true;
            live.now--;
            setImmediate( () => child.emit( 'exit', code ) );
        }
    };
    started.push( { modulePath, options } );
    live.now++;
    live.most = Math.max( live.most, live.now );

    child.kill = () => exit( 0 );
    child.postMessage = ( { job } ) => {
        let archived = 0;
        runJob( job, message => {
            if ( exited ) return;
            if ( message.type === 'archived' && crashAfter != null && ++archived > crashAfter ) {
                exit( 1 );
                return;
            }
            setImmediate( () => !exited && child.emit( 'message', message ) );
        } );
    };
    setImmediate( () => child.emit( 'spawn' ) );
    return child;
};

( async () => {

    // --== Names ==--
    const named = folder( 'named' );
    const date = new Date( 1795910400 * 1000 );
    let name = archiveOutputPath( named, 'eqlog_Greggs_frostreaver.txt', date );
    check( 'The zip is named after the log and the time in seconds', path.basename( name ) === 'eqlog_Greggs_frostreaver_1795910400_archived.zip', path.basename( name ) );
    fs.writeFileSync( name, 'taken' );
    name = archiveOutputPath( named, 'eqlog_Greggs_frostreaver.txt', date );
    check( 'A taken name gets -2', path.basename( name ) === 'eqlog_Greggs_frostreaver_1795910400_archived-2.zip', path.basename( name ) );
    fs.writeFileSync( `${name}.partial`, 'half written' );
    name = archiveOutputPath( named, 'eqlog_Greggs_frostreaver.txt', date );
    check( 'A name with an unfinished zip gets the next number', path.basename( name ) === 'eqlog_Greggs_frostreaver_1795910400_archived-3.zip', path.basename( name ) );

    name = archiveOutputPath( named, 'eqlog_Greggs_frostreaver.txt', date, { taken: new Set( [ path.join( named, 'eqlog_Greggs_frostreaver_1795910400_archived-3.zip' ) ] ) } );
    check( 'A name given to another log in the job gets the next number', path.basename( name ) === 'eqlog_Greggs_frostreaver_1795910400_archived-4.zip', path.basename( name ) );

    const install = folder( 'install' );
    folder( 'install/Logs' );
    check( 'Zips go in the EverQuest Logs folder by default', defaultArchiveFolder( 'D:\\Other\\eqlog_A_x.txt', install ) === path.join( install, 'Logs' ) );
    check( 'Without the install folder, zips go next to the log', defaultArchiveFolder( path.join( named, 'eqlog_A_x.txt' ), null ) === named );
    check( 'With a missing install folder, zips go next to the log', defaultArchiveFolder( path.join( named, 'eqlog_A_x.txt' ), path.join( tmp, 'nowhere' ) ) === named );

    // --== Worker: good job ==--
    const good = folder( 'good' );
    const a = writeLog( path.join( good, 'archive_eqlog_A_x.txt' ), 2000 );
    const b = writeLog( path.join( good, 'archive_eqlog_B_x.txt' ), 3000 );
    const aHash = hash( a );
    const aZip = path.join( good, 'eqlog_A_x_1_archived.zip' );
    const bZip = path.join( good, 'eqlog_B_x_1_archived.zip' );
    let sent = await run( [
        { source: a, entryName: 'eqlog_A_x.txt', output: aZip },
        { source: b, entryName: 'eqlog_B_x.txt', output: bZip },
    ] );
    check( 'Each log gets its own zip', fs.existsSync( aZip ) && fs.existsSync( bZip ) );
    check( 'Each zip holds one entry with the log\'s name', new AdmZip( aZip ).getEntries().map( e => e.entryName ).join() === 'eqlog_A_x.txt' );
    check( 'The archived contents are complete', zipText( aZip ).equals( fs.readFileSync( a ) ) && zipText( bZip ).equals( fs.readFileSync( b ) ) );
    check( 'The worker leaves the logs alone', fs.existsSync( a ) && fs.existsSync( b ) && hash( a ) === aHash );
    check( 'No temporary files are left', !fs.readdirSync( good ).some( f => f.endsWith( '.partial' ) ) );
    check( 'Each log is reported as archived', sent.filter( m => m.type === 'archived' ).map( m => m.source ).join() === [ a, b ].join() );
    check( 'The reported size is the zip\'s size', sent.find( m => m.type === 'archived' ).bytes === fs.statSync( aZip ).size );
    check( 'The size read from the log is reported', sent.find( m => m.type === 'archived' ).sourceBytes === fs.statSync( a ).size );
    check( 'Done is the last message', sent.at( -1 )?.type === 'done' && sent.at( -1 ).jobId === 'job-1' );
    check( 'Nothing failed', !sent.some( m => m.type === 'archiveFailed' ) );
    const percents = sent.filter( m => m.type === 'progress' ).map( m => m.percent );
    check( 'Progress goes from 0 up to the last log, and never past 1', percents.length > 0 && percents[ 0 ] === 0 && percents.every( ( p, i ) => p >= 0 && p <= 1 && ( i === 0 || p >= percents[ i - 1 ] ) ), percents.join( ',' ) );

    // --== Worker: failures ==--
    const bad = folder( 'bad' );
    const c = writeLog( path.join( bad, 'archive_eqlog_C_x.txt' ), 100 );
    const d = writeLog( path.join( bad, 'archive_eqlog_D_x.txt' ), 100 );
    const cHash = hash( c );
    const taken = path.join( bad, 'taken.zip' );
    fs.writeFileSync( taken, 'an older archive' );
    const takenHash = hash( taken );
    const dZip = path.join( bad, 'eqlog_D_x_1_archived.zip' );
    sent = await run( [
        { source: c, entryName: 'eqlog_C_x.txt', output: path.join( bad, 'missing-folder', 'c.zip' ) },
        { source: path.join( bad, 'does-not-exist.txt' ), entryName: 'eqlog_E_x.txt', output: path.join( bad, 'e.zip' ) },
        { source: c, entryName: 'eqlog_C_x.txt', output: taken },
        { source: d, entryName: 'eqlog_D_x.txt', output: dZip },
    ] );
    const failedSources = sent.filter( m => m.type === 'archiveFailed' );
    check( 'A zip that can\'t be written is reported', failedSources.some( m => m.source === c && /missing-folder|ENOENT/.test( m.error ) ), JSON.stringify( failedSources[ 0 ] ) );
    check( 'A missing log is reported instead of hanging', failedSources.some( m => m.source.endsWith( 'does-not-exist.txt' ) ) );
    check( 'An existing file is never replaced', hash( taken ) === takenHash && failedSources.some( m => /already exists/.test( m.error ) ) );
    check( 'A failure keeps the log', fs.existsSync( c ) && hash( c ) === cHash );
    check( 'One failure doesn\'t stop the others', fs.existsSync( dZip ) && zipText( dZip ).equals( fs.readFileSync( d ) ) );
    check( 'A failure leaves no temporary files', !fs.readdirSync( bad ).some( f => f.endsWith( '.partial' ) ) && !fs.existsSync( path.join( bad, 'e.zip' ) ) );
    check( 'The job still finishes', sent.at( -1 )?.type === 'done' );

    // --== Worker: a bigger log ==--
    const big = folder( 'big' );
    const e = writeLog( path.join( big, 'eqlog_Big_x.txt' ), 200000 );
    const eZip = path.join( big, 'eqlog_Big_x_1_archived.zip' );
    sent = await run( [ { source: e, entryName: 'eqlog_Big_x.txt', output: eZip } ] );
    check( 'A bigger log is archived complete', fs.existsSync( eZip ) && zipText( eZip ).equals( fs.readFileSync( e ) ), `${fs.statSync( e ).size} bytes` );
    check( 'The zip is smaller than the log', fs.statSync( eZip ).size < fs.statSync( e ).size / 5, `${fs.statSync( eZip ).size} of ${fs.statSync( e ).size}` );

    // --== Runner ==--
    const runs = folder( 'runner' );
    const progress = [];
    const started = [];
    const live = { now: 0, most: 0 };
    let archiver = new LogArchiver( { log: quiet, onProgress: p => progress.push( p ), fork: fakeFork( { started, live } ) } );
    const f = writeLog( path.join( runs, 'eqlog_F_x.txt' ), 100 );
    const g = writeLog( path.join( runs, 'eqlog_G_x.txt' ), 100 );
    const first = archiver.archive( [ { source: f, entryName: 'eqlog_F_x.txt', output: path.join( runs, 'f.zip' ) } ] );
    const second = archiver.archive( [ { source: g, entryName: 'eqlog_G_x.txt', output: path.join( runs, 'g.zip' ) } ] );
    check( 'The runner is busy while jobs wait', archiver.isBusy );
    let r1 = await first;
    let r2 = await second;
    check( 'Only one job runs at a time', live.most === 1, live.most );
    check( 'Each job reports what was archived', r1.archived.length === 1 && r1.archived[ 0 ].source === f && r2.archived.length === 1 && r2.archived[ 0 ].source === g );
    check( 'Each job starts its own worker', started.length === 2 && started.every( s => s.modulePath.endsWith( path.join( 'threads', 'log-archive-worker.js' ) ) ) );
    check( 'The runner is idle afterwards', !archiver.isBusy );
    check( 'The main window is told when archiving is complete', progress.at( -1 )?.completePercent === 1 && progress.at( -1 ).label === 'Archiving complete' );
    check( 'Progress stays below complete until the end', progress.slice( 0, -1 ).every( p => p.completePercent < 1 ) );

    // A worker that stops partway: the logs it didn't report count as failed.
    progress.length = 0;
    archiver = new LogArchiver( { log: quiet, onProgress: p => progress.push( p ), fork: fakeFork( { crashAfter: 1 } ) } );
    const h = writeLog( path.join( runs, 'eqlog_H_x.txt' ), 100 );
    const i = writeLog( path.join( runs, 'eqlog_I_x.txt' ), 100 );
    let r = await archiver.archive( [
        { source: h, entryName: 'eqlog_H_x.txt', output: path.join( runs, 'h.zip' ) },
        { source: i, entryName: 'eqlog_I_x.txt', output: path.join( runs, 'i.zip' ) },
    ] );
    check( 'A worker that stops partway keeps what it reported', r.archived.length === 1 && r.archived[ 0 ].source === h );
    check( 'Logs it didn\'t report count as failed', r.failed.length === 1 && r.failed[ 0 ].source === i && /stopped/.test( r.failed[ 0 ].error ), JSON.stringify( r.failed ) );
    check( 'The main window is told archiving failed', progress.at( -1 )?.completePercent === 1 && progress.at( -1 ).label === 'Archiving failed' );

    // A job with nothing to archive doesn't start a worker.
    const none = [];
    archiver = new LogArchiver( { log: quiet, fork: fakeFork( { started: none } ) } );
    r = await archiver.archive( [] );
    check( 'An empty job starts no worker', none.length === 0 && r.archived.length === 0 && r.failed.length === 0 );

    // Stopping drops waiting jobs, and their logs count as failed.
    archiver = new LogArchiver( { log: quiet, fork: fakeFork() } );
    const running = archiver.archive( [ { source: f, entryName: 'eqlog_F_x.txt', output: path.join( runs, 'f2.zip' ) } ] );
    const waiting = archiver.archive( [ { source: g, entryName: 'eqlog_G_x.txt', output: path.join( runs, 'g2.zip' ) } ] );
    archiver.stop();
    const [ ran, dropped ] = await Promise.all( [ running, waiting ] );
    check( 'Stopping drops the waiting jobs', dropped.archived.length === 0 && dropped.failed.length === 1 && dropped.failed[ 0 ].source === g );
    check( 'Stopping ends the running job', ran.archived.length + ran.failed.length === 1 );
    check( 'Stopping leaves the logs', fs.existsSync( f ) && fs.existsSync( g ) );

    fs.rmSync( tmp, { recursive: true, force: true } );
    finish();

} )().catch( error => {
    fs.rmSync( tmp, { recursive: true, force: true } );
    abort( error );
} );
