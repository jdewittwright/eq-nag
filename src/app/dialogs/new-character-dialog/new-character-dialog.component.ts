import { Component, OnInit, Inject, ElementRef, ViewChild, ChangeDetectionStrategy } from '@angular/core';
import { MatDialogRef, MAT_DIALOG_DATA } from '@angular/material/dialog';
import { CharacterModel, NewCharacterOptionModel } from 'src/app/core.model';
import { IpcService } from 'src/app/ipc.service';
import { customAlphabet } from 'nanoid';
import { MatSelectChange } from '@angular/material/select';
import { MatSnackBar } from '@angular/material/snack-bar';
import * as _ from 'lodash-es';

const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const nanoid = customAlphabet( alphabet, 16 );

@Component( {
    selector: 'app-new-character-dialog',
    templateUrl: 'new-character-dialog.component.html',
    styleUrls: ['../dialog.styles.scss', '../../core.scss', '../../modal.scss', 'new-character-dialog.component.scss'],
    changeDetection: ChangeDetectionStrategy.Eager,
    standalone: false
} )
export class NewCharacterDialogComponent implements OnInit {

    public url: string;
    public eqFolder: string = undefined;
    public model: CharacterModel | undefined = undefined;
    public serverOptions: NewCharacterOptionModel[] = [];
    public server: NewCharacterOptionModel;
    public existingCharacters: CharacterModel[] = [];
    public panel: 'missingInstallFolder' | 'selectCharacter' | 'modelReview' | 'manualInput' = 'selectCharacter';
    public selectedService: string = 'daybreak';
    public otherServiceName: string = '';

    @ViewChild( 'fileSelector' ) private fileSelector: ElementRef<HTMLInputElement>;

    constructor(
        public dialogRef: MatDialogRef<NewCharacterDialogComponent>,
        @Inject( MAT_DIALOG_DATA ) public data: any,
        public ipcService: IpcService,
        private snackBar: MatSnackBar,
    ) { }

    ngOnInit(): void {
        this.ipcService.getCharacters().subscribe( characters => {
            this.existingCharacters = characters;
        } );
        this.ipcService.getEqInstallFolder().subscribe( folder => {
            this.eqFolder = folder;
            this.populateCharacterOptions();

            if (this.eqFolder == undefined) {
                this.panel = 'missingInstallFolder';
            }
        } );
    }









    
    /**
     * Retrieves and populates the character options.
     */
    populateCharacterOptions(): void {
        
        let logsPath: string = this.eqFolder + '\\Logs';

        this.ipcService.getCharacterOptions( logsPath ).subscribe( options => {
            for ( let key in options ) {
                if ( options.hasOwnProperty( key ) ) {
                    let option: NewCharacterOptionModel = new NewCharacterOptionModel();
                    option.server = key;
                    option.options = options[ key ];
                    
                    this.serverOptions.push( option );
                }
            }
        } );
        
    }









    
    /**
     * Returns the character id of the character specified by their log file.
     * 
     * @param logFile The log file for the desired character.
     */
    findCharacterId( logFile: string ): string {
        
        if ( logFile ) {
            for ( let i = 0; i < this.existingCharacters?.length; i++ ) {
                if ( this.existingCharacters[ i ].logFile?.toLowerCase() === logFile?.toLowerCase() ) {
                    return this.existingCharacters[ i ].characterId;
                }
            }
        }

        return null;
    }









    
    /**
     * 
     * @param e The mat select change event args.
     * @param p99 If true, the selected character is on the p99 service.
     * @param daybreak If  true, the selected character is on the daybreak service.
     */
    selectModel( e: MatSelectChange, p99: boolean = false, daybreak: boolean = false ): void {
        this.model = e.value;
        this.model.p99 = p99 === true;
        this.model.thj = e.value.thj === true;
        this.model.daybreak = daybreak === true || this.server?.service === 'Daybreak';

        // console.log( 'Selected model:', this.model );
        // console.log( 'Selected server:', this.server );
        // this.model.thj = true;
    }









    
    /**
     * Changes the selected server.
     * 
     * @param e The mat select change event args.
     */
    selectServerModel( e: MatSelectChange ): void {
        this.server = e.value;
        console.log( 'Selected server:', e.value );
    }









    
    /**
     * Submits the current model to the service to create the character.
     */
    create(): void {
        this.ipcService.createCharacter( this.model ).subscribe( characterId => {
            if ( characterId != null ) {
                this.snackBar.open( 'Character added!', 'Dismiss', { duration: 2500 } );
                this.dialogRef.close( characterId );
            }
        } );
    }









    
    /**
     * Shows the file selector dialog.
     */
    showFileSelector() {
        this.fileSelector.nativeElement.click();
    }









    
    /**
     * Clears the selected character.
     */
    cancelCharacter() {
        this.model = undefined;
        this.fileSelector.nativeElement.value = null;
        this.panel = this.eqFolder == null ? 'missingInstallFolder' : 'selectCharacter';
    }










    /**
     * Uses manual user input to create a character model.
     */
    createManualModel() {
        this.model.server = this.model.server?.toLowerCase() || '';
        this.model.p99 = this.selectedService == 'p99';
        this.model.daybreak = this.selectedService == 'daybreak';
        this.model.takp = this.selectedService == 'takp';
        this.model.thj = this.selectedService == 'thj';

        this.panel = 'modelReview';
    }










    /**
     * Handles the file select event and parses the selected log file for character import.
     * 
     * @param e The event args.
     */
    fileSelected( e: any ) {
        if ( this.fileSelector.nativeElement.files?.length > 0 ) {
            const characterLogPath = window.api.getPathForFile( this.fileSelector.nativeElement.files[ 0 ] );
            const eqInstallFolder: string = characterLogPath.split( '\\Logs' )[ 0 ];

            // eqlog_Name_server.txt, eqlog_Name_P1999Green.txt, eqlog_Name_project1999.txt,
            // eqlog_Name_pq.proj.txt or eqlog_Name_thj.txt.
            const log = window.api.parseLogFileName( characterLogPath );
            if ( log != null ) {

                let option: CharacterModel = new CharacterModel();

                option.name = log.character;
                option.logFile = `${characterLogPath}`;
                option.daybreak = log.kind === 'daybreak';
                option.p99 = log.kind === 'p99';
                option.takp = log.kind === 'takp';
                option.thj = log.kind === 'thj';

                if ( log.kind === 'thj' ) {
                    option.server = 'The Heroes Journey';
                } else if ( log.kind === 'takp' ) {
                    option.server = 'quarm'; // TODO: Find where this is used to display a value.
                } else {
                    option.server = log.server;
                }

                this.model = option;

                if ( log.kind === 'daybreak' ) {
                    this.ipcService.setEqInstallFolder( eqInstallFolder );
                }
            }

            if ( this.model == undefined ) {
                this.model = new CharacterModel();
                this.model.logFile = `${characterLogPath}`;
                this.panel = 'manualInput';
            } else {
                this.panel = 'modelReview';
            }
        }
    }
    
}
