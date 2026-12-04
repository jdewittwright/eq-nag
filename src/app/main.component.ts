import { Component, ViewChild, ElementRef, OnInit, ChangeDetectionStrategy } from '@angular/core';
import * as _ from 'lodash-es';
import { MatSnackBar } from '@angular/material/snack-bar';
import { IpcService } from './ipc.service';
import { DkpEntryModel, OverlayWindowModel, FocusEffectSettings, StylePropertiesModel, FctStylesModel, VersionNumber } from './core.model';
import { DialogService } from './dialogs/dialog.service';
import { customAlphabet } from 'nanoid';
import { SetupService } from './setup/setup.service';
import { CharactersListComponent } from './characters-list/characters-list.component';
import { ColoredString } from './dialogs/dialog.model';
import { SettingsComponent } from './settings/settings-component/settings.component';
import { TriggersComponent } from './triggers/triggers.component';

const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const nanoid = customAlphabet( alphabet, 16 );

const settingsTab = 4;

@Component( {
    selector: 'app-main',
    templateUrl: 'main.component.html',
    styleUrls: ['main.component.scss', 'core.scss'],
    changeDetection: ChangeDetectionStrategy.Eager,
    standalone: false
} )
export class MainComponent implements OnInit {

    public msg: string;
    public dkpEntries: DkpEntryModel[] = [];
    public logFile: string = 'Not Selected';
    public showConsole: boolean = true;
    public selectedTab: number = 0;
    public enableFct: boolean = false;
    public showCriticalsInline: boolean = false;
    public overlays: OverlayWindowModel[] = [];
    public damageDealtOverlayId: string;
    public damageTakenOverlayId: string;
    public focusEffectSettings: FocusEffectSettings = new FocusEffectSettings();
    public isDev: boolean = false;
    public _testDealtOverlayId: string = 'wT8389KxT5zlsaiE';
    public _testTakenOverlayId: string = 'wT8389KxT5zlsaiE';
    public _testId: number;
    public _testIndex: number = 0;
    public _testdata = [
        '[Sat Mar 14 13:45:08 2020] You hit an ikaav binder pet for 12827 points of physical damage by Ferocious Kick X.',
        '[Sat Mar 14 13:46:08 2020] You kick an ikaav binder pet for 1299 points of damage. (Riposte Strikethrough)',
        '[Sat Mar 14 13:47:08 2020] You crush a kyv hunter for 5361 points of damage. (Riposte)',
        '[Sat Mar 14 13:48:08 2020] You slash an aneuk fleshthreader for 10742 points of damage.',
        '[Sat Mar 14 13:49:08 2020] You slash a kyv hunter for 29027 points of damage. (Lucky Critical)',
    ];
    public movingFolderSource: string = null;
    public setupCompleted: boolean = true;

    public combatType: string = 'DmgOut';
    public fctStyles: FctStylesModel = null;

    public transmitPercent: number | null = null;
    public transmitLabel: string | null = null;
    public archivePercent: number |  null = null;
    public archiveLabel: string = null;
    public closeAfterArchive: boolean = false;
    public showingUpdateConfirmation: boolean = false;

    @ViewChild( 'fileSelector' ) private fileSelector: ElementRef<HTMLInputElement>;
    @ViewChild( 'characterList', { static: true } ) private characterList: CharactersListComponent;
    @ViewChild( 'settingsPanel', { static: true } ) private settingsPanel: SettingsComponent;
    @ViewChild( 'triggersList', { static: true } ) private triggersList: TriggersComponent;

    public get fctOverlays(): OverlayWindowModel[] {
        return this.overlays.filter( f => f.overlayType === 'FCT' );
    }

    constructor(
        private readonly snackBar: MatSnackBar,
        private readonly ipcService: IpcService,
        private readonly dialogService: DialogService,
        private readonly setupService: SetupService,
    ) {
    }

    ngOnInit(): void {

        this.ipcService.updateAvailable().subscribe( updateInfo => {
            
            if ( this.showingUpdateConfirmation ) {
                // If the update confirmation is already showing, then ignore this event.
                return;
            }

            this.ipcService.logInfo( `captured update info; ${JSON.stringify( updateInfo ?? {} )}` );
            let msg = `Update ${updateInfo.version} is available.  Would you like to install the update now?`;
            this.dialogService.showAskDialog(
                'Install Update?', msg, 'Click "Yes" to close Nag and install the update.', 'Click "No" to close this dialog and wait until Nag restarts to install the update.',
                confirmed => {
                    if ( confirmed ) {
                        this.ipcService.quitAndInstallUpdate();
                    } else {
                        this.ipcService.stopUpdateCheck();
                    }

                    this.showingUpdateConfirmation = false;
                } );
            
            this.showingUpdateConfirmation = true;
        } );
        
        this.ipcService.getSetupCompleted().subscribe( completed => {
            this.setupCompleted = completed;
            if ( !completed ) {
                this.runSetupWizard();
            }
        } );

        this.ipcService.tickReceived().subscribe( data => {
            
            this.dkpEntries = data.dkpEntries;
            this.logFile = data.logFile;
            this.overlays = data.overlays;
            this.enableFct = data.enableFct;
            this.showCriticalsInline = data.fctShowCriticalsInline;
            this.damageDealtOverlayId = data.damageDealtOverlayId;
            this.damageTakenOverlayId = data.damageReceivedOverlayId;
            this.fctStyles = data.fctStyles;
            
            this.ipcService.getSetupCompleted().subscribe( completed => this.setupCompleted = completed );

        } );

        this.ipcService.onShowLogBackupHistory().subscribe( () => {
            this.selectedTab = settingsTab;
            this.settingsPanel.showLogBackupHistory();
        } );

        this.ipcService.logFileChanged().subscribe( data => this.logFile = data );
        this.ipcService.consoleLogRequested().subscribe( data => console.log( 'from main', data ) );
        this.ipcService.getAppIsDev().subscribe( isDev => this.isDev = isDev );
        
        this.ipcService.mainWindowAngularReady();

        this.ipcService.orphanedTriggersFound().subscribe( found => {
            if ( found ) {
                this.dialogService
                    .showWarningDialog(
                        'Orphaned Triggers', [
                        'Triggers were found that do not have a parent folder, or the parent folder has been deleted.',
                        'These triggers have been moved to the "Orphaned Triggers" folder.',
                        'The way folders are deleted has been changed.',
                        new ColoredString( 'Now, when deleting a folder, all sub-folders and all triggers in the hierarchy will be ~~**deleted**~~.', '#f44336' )
                    ] );
            }
        } );

        this.ipcService.missingPackageOverlayFound().subscribe( packageOverlay => {
            this.dialogService.showMapPackageOverlayDialog( packageOverlay ).subscribe( overlay => {
                if ( overlay ) {
                    this.ipcService.packageOverlayMapped( packageOverlay.overlayId, overlay.overlayId );
                } else {
                    this.dialogService.showWarningDialog( 'Package Install Cancelled', [ 'No overlay selected.', 'The package has not been installed!' ] );
                }
            } );
        } );

        this.ipcService.getAppVersion().subscribe( currentVersion => {
            this.ipcService.getLastUpdateNotesViewed().subscribe( updateNotesVersion => {

                if ( updateNotesVersion == null ) {
                    // If the version seen is null, show the update notes.
                    this.showLatestUpdateNotes();
                    return;
                }
                let versionCurrent = new VersionNumber( currentVersion );
                if ( versionCurrent.prerelease ) {
                    // Test builds have no release notes on GitHub.
                    return;
                }
                let versionNotesLastSeen = new VersionNumber( updateNotesVersion );

                if ( VersionNumber.CompareVersions( versionNotesLastSeen, versionCurrent ) === -1 ) {
                    // If the version seen is less than version latest, show the update notes.
                    this.showLatestUpdateNotes( currentVersion );
                }
            } );
        } );

        this.ipcService.onBackupProgress().subscribe( progress => {
            
            this.archiveLabel = progress.label;
            this.archivePercent = progress.completePercent;

            if ( progress.completePercent >= 1 ) {
                setTimeout( () => {
                    this.archiveLabel = null;
                    this.archivePercent = null;

                    if ( this.closeAfterArchive ) {
                        this.quitApp();
                    }
                }, 2500 );
            }
        } );

        this.ipcService.onQuitFalure().subscribe( data => {
            if ( data.code === 'backup' ) {
                this.dialogService.showQuestionDialog( 'Archive in Progress',
                    [ 'There is an archive in progress', 'If you close Nag now, the remaining logs are archived the next time it starts.' ],
                    [
                        {
                            question: [ 'Wait for the archive process to complete.' ],
                            buttonText: 'Close after Archiving',
                            action: () => {
                                if ( this.archivePercent > 0 ) {
                                    this.closeAfterArchive = true;
                                } else {
                                    this.quitApp();
                                }
                            },
                            cssClass: 'color-green',
                        },
                        // TODO: Add option to safely interrupt the archive process.
                        // {
                        //     question: [ 'Close Nag after the current file is archived.', 'If there are multiple files queued for archive, or a file is in the middle of archiving, those will be interrupted.', 'This will still leave the archive valid.' ],
                        //     buttonText: 'Safely Close Now',
                        //     action: () => {
                        //         if ( this.archivePercent > 0 ) {
                        //             this.closeAfterArchive = true;
                        //         } else {
                        //             this.quitApp();
                        //         }
                        //     },
                        //     cssClass: '',
                        // },
                        {
                            question: [ 'Close Nag immediately, without waiting for the archive process.' ],
                            buttonText: 'Close Immediately',
                            action: () => this.quitApp( true ),
                            cssClass: 'color-orange',
                        },
                    ],
                    true
                );
            }
        } );

        window.setTimeout( () => {
            // TODO: I don't think this is functionally doing anything.
            this.ipcService.mainWindowLoaded();
        }, 60 * 1000 );

    }










    /**
     * Loads the latest update notes window.
     */
    public showLatestUpdateNotes( version: string | undefined = undefined ) {
        this.ipcService.showUpdateNotesWindow( version ? `v${version}` : undefined );
    }

    runSetupWizard() {
        this.setupService.showSetupWizard().subscribe( () => {
            this.characterList.loadCharacters();
            this.ipcService.requestTick();
        } );
    }

    removeEntry( entry: any ): void {
        this.ipcService.removeDkpAward( entry );
    }

    quitApp( forceQuit: boolean = false ): void {
        this.ipcService.quitApp( forceQuit === true ? true : false );
    }

    minimizeTaskbar(): void {
        this.ipcService.minimizeApp();
    }

    sendToTray(): void {
        this.ipcService.sendToTray();
    }

    openModal() {
        this.fileSelector.nativeElement.click();
    }

    fileSelected( e: any ) {
        // TODO: This is not used any longer. Confirm and remove.
        const filePath: string = window.api.getPathForFile( this.fileSelector.nativeElement.files[ 0 ] );
        this.ipcService.updateLogFile( filePath );
    }

    onChangeTabs( selectedIndex: number ): void {
        this.selectedTab = selectedIndex;
        this.showConsole = selectedIndex === 0;

        if ( selectedIndex === settingsTab ) {
            this.settingsPanel.loadSettings();
        }
    }

    onEnableFctChange(): void {
        this.ipcService.updateEnableFct( this.enableFct );
    }

    onShowCriticalsInlineChange(): void {
        this.ipcService.updateEnableFctShowCriticalsInline( this.showCriticalsInline );
    }

    onChangeDealtFctOverylays(): void {
        this.ipcService.updateDamageDealtOverlayId( this.damageDealtOverlayId );
    }

    onChangeReceivedFctOverylays(): void {
        this.ipcService.updateDamageReceivedOverlayId( this.damageTakenOverlayId );
    }

    parseToBulkUpload(): void {
        let bulkUploadString: string = '';
        if ( this.dkpEntries ) {

            this.dkpEntries.forEach( item => {
                bulkUploadString += `${item.item};${item.dkp};${item.character} Gratss\r\n`;
            } );

            // Send the data to the clipboard
            this.ipcService.sendTextToClipboard( bulkUploadString.replace( /\r\n$/gi, '' ) );

            // Notify the user of success
            this.snackBar.open( 'Bulk data has been copied to your clipboard!', 'Dismiss', { duration: 5000 } );
        }
    }

    markAllDkpEntered(): void {
        this.ipcService.markDkpEntriesAsEntered( this.dkpEntries );
    }

    resetDkpLog(): void {
        this.ipcService.clearDkpLog();
    }

    public checkForUpdate() {
        // let v = new UpdateInfo
    }

    public updateFocusEffectSettings(): void {
        this.ipcService.updateFocusEffectSettings( this.focusEffectSettings );
    }

    public selectMoveSourceFolder( target: any ): void {
        this.movingFolderSource = target;
    }
    
    public styleChange( style: StylePropertiesModel ) {
        this.ipcService.saveFctStyles( this.fctStyles );
    }

    public showEasyWindow(): void {
        this.ipcService.showEasyWindow().subscribe();
    }

    public testFn(): void {
        // large file test: E:\\EverQuest\\Logs\\backup\\20220721\\eqlog_Halifor_rizlona.txt
        
        this.dialogService.showDeathRecapDialog();
        // this.ipcService.findPlayerCharacterDeaths( 'E:\\EverQuest\\Logs\\eqlog_Ryvn_rizlona.txt' ).subscribe( deaths => console.log( 'deaths', deaths ) );
        // this.ipcService.findPlayerCharacterDeaths( 'E:\\EverQuest\\Logs\\eqlog_Israphel_rizlona.txt' ).subscribe( deaths => console.log( 'deaths', deaths ) );
        // this.ipcService.findPlayerCharacterDeaths( 'E:\\EverQuest\\Logs\\eqlog_Eryndhel_rizlona.txt' ).subscribe( deaths => console.log( 'deaths', deaths ) );
        
        // this.ipcService.simulateLogParse( 'E:\\everquest\\Logs\\Backup\\eqlog_Ryvn_mangler_20201024_204401.txt' );
        // // this.ipcService.sendTestModel( `Target Name --== Dot Name ==--` );
        // this.ipcService.sendTestFn( '[Fri Oct 02 09:34:19 2020] You begin casting Funeral Pyre of Kelador.' );
        // window.setTimeout( () => { this.ipcService.sendTestFn( '[Fri Oct 02 09:34:25 2020] A carrion beetle hatchling has taken 350 damage from your Funeral Pyre of Kelador.' ); }, 1000 );
        // // A carrion beetle hatchling has taken 350 damage from your Funeral Pyre of Kelador.
        // window.setTimeout( () => { this.ipcService.sendTestFn( '[Fri Oct 02 09:34:21 2020] a carrion beetle hatchling is enveloped in a funeral pyre.' ); }, 2000 );
        // window.setTimeout( () => { this.ipcService.sendTestFn( '[Fri Oct 02 09:34:25 2020] A carrion beetle hatchling has taken 350 damage from your Funeral Pyre of Kelador.' ); }, 6000 );
        // window.setTimeout( () => { this.ipcService.sendTestFn( '[Fri Oct 02 09:34:25 2020] You have slain a carrion beetle hatchling!' ); }, 6000 );

        // if ( this._testId > 0 ) {
        //     window.clearInterval( this._testId );
        //     this._testId = null;
        //     this._testIndex = 0;
        // } else {
        //     for ( var i = 0; i < this._testdata.length; i++ ){
        //         let _i = i;
        //         window.setTimeout( () => {
        //             console.log( 'sending', _i, this._testdata[ _i ] );
        //             this.ipcService.sendTestFn( this._testdata[ _i ] )
        //         }, i * 1000 );
        //     }
        //     // this.ipcService.sendTestFn( { overlayId: this._testDealtOverlayId, dealt: true, text: '' + Math.floor(Math.random() * 999 + 1) } );
        //     // this.ipcService.sendTestFn( { overlayId: this._testDealtOverlayId, dealt: true, text: '' + Math.floor(Math.random() * 999 + 1) } );
        //     // this.ipcService.sendTestFn( { overlayId: this._testDealtOverlayId, dealt: true, text: '' + Math.floor(Math.random() * 999 + 1), critical: true } );
        //     // this.ipcService.sendTestFn( { overlayId: this._testDealtOverlayId, dealt: true, text: '' + Math.floor(Math.random() * 999 + 1), critical: true } );
        //     // this.ipcService.sendTestFn( { overlayId: this._testDealtOverlayId, dealt: true, text: '' + Math.floor(Math.random() * 999 + 1), critical: true } );
        //     // this.ipcService.sendTestFn( { overlayId: this._testDealtOverlayId, dealt: true, text: '' + Math.floor(Math.random() * 999 + 1), critical: true } );
        //     // this.ipcService.sendTestFn( { overlayId: this._testDealtOverlayId, dealt: true, text: '' + Math.floor(Math.random() * 999 + 1), critical: true } );
        //     // this.ipcService.sendTestFn( { overlayId: this._testDealtOverlayId, dealt: true, text: '' + Math.floor(Math.random() * 999 + 1), critical: true } );
        //     // this.ipcService.sendTestFn( { overlayId: this._testDealtOverlayId, dealt: true, text: '' + Math.floor(Math.random() * 999 + 1), critical: true } );
        //     // this._testId = window.setInterval( () => {
        //     //     // this.ipcService.sendTestFn( { overlayId: this._testDealtOverlayId, dealt: true, text: '' + Math.floor(Math.random() * 999 + 1) } );
        //     // }, 1000 );
        // }
        
    }

}
