import {sourceIdentity} from './common/artifacts.mjs'
import {homedir} from 'node:os'
import {createPublicKey,createHash,sign} from 'node:crypto'
import {load,dump} from 'js-yaml'
import {mkdir,writeFile,readFile} from 'node:fs/promises'
import {resolve,join} from 'node:path'
import {WineVmManager} from 'app-builder-lib/out/vm/WineVm.js'
import {UninstallerReader} from 'app-builder-lib/out/targets/nsis/nsisUtil.js'
import {build,Platform,Arch} from 'electron-builder'
import {stageApp,inspectPackage} from './package.mjs'
import {builderConfig} from './common/electron.mjs'
import {loadConfig} from './common/config.mjs'
if (process.env.RIMI_PREVIEW_ORIGIN || process.env.RIMI_F1_ORIGIN) throw Error('미리보기 설정을 해제하세요.')
const config=await loadConfig('release.config.json')
const version=process.argv[2]
if(!/^\d+\.\d+\.\d+$/.test(version))throw Error('세 자리 버전을 지정하세요.')
const base=resolve('out/windows',version),stage=join(base,'stage'),output=join(base,'artifacts')
const feed='https://wikirim.com/downloads/rimi/'
const key=await readFile(join(homedir(),'.local/share/rimi-release/sign.pem'))
const releaseKey=createPublicKey(key).export({type:'spki',format:'pem'})
const identity=await sourceIdentity(process.cwd())
if(identity.source!==process.env.RIMI_RELEASE_COMMIT) throw Error('커밋 기반 빌드가 필요합니다.')
const app={...config.app,...identity,updateFeed:feed,releaseKey}
await mkdir(base,{recursive:true})
const notices=await stageApp(stage,app,'win32-x64',version)
const opts=builderConfig(config,{app,stage,output,version,arch:'x64',feed})
// Use builder's native NSIS extractor for the intermediate uninstaller on Linux.
// Do not execute a Windows binary on the build host.
if(process.platform==='linux'){
  const installer=join(output,'Rimi-Setup-'+version+'.exe')
  WineVmManager.prototype.exec=async (file,args)=>{
    if(file!==installer||args.length)throw Error('Unexpected Windows build step: '+file)
    await UninstallerReader.exec(file,installer.slice(0,-3)+'__uninstaller.exe')
  }
}
opts.win.signExecutable=false
opts.win.icon=resolve('apps/wikirim/src/renderer/rimi.png')
opts.nsis.installerLanguages=['ko_KR','en_US']
opts.nsis.language='1042'
opts.artifactName='Rimi-Setup-${version}.exe'
opts.extraResources=[{from:join(base,'notices.json'),to:'THIRD-PARTY-NOTICES.json'},
  {from:resolve('LICENSE'),to:'Rimi-LICENSE.txt'},{from:resolve('licenses'),to:'licenses'}]
await writeFile(join(base,'notices.json'),JSON.stringify(notices))
await build({targets:Platform.WINDOWS.createTarget(['nsis'],Arch.x64),config:opts,publish:'never'})
await inspectPackage({resources:join(output,'win-unpacked/resources'),stage})
const manifest=join(output,'latest.yml')
const metadata=load(await readFile(manifest,'utf8'))
const [{url,sha512,size}]=metadata.files
const exe=await readFile(join(output,url))
if (url!=='Rimi-Setup-'+version+'.exe'||metadata.version!==version||size!==exe.length||sha512!==createHash('sha512').update(exe).digest('base64')) throw Error('설치 파일 검증 실패')
metadata.source=identity.source
metadata.signature=sign(null,Buffer.from(JSON.stringify([version,url,sha512,size])),key).toString('base64')
await writeFile(manifest,dump(metadata))
