import {attachMatrixBridge} from '../scripts/exit-matrix/bridge.js';
import {guardPresentationInput} from './presentation-input.js';
import {during,errorContext,errorMessage} from './errors.js';

// The packager gives the complete runtime graph one content-addressed directory.
const runtimeRoot = typeof __MY98_RUNTIME_ROOT__ === 'string' ? __MY98_RUNTIME_ROOT__ : '../my98-runtime/';
const runtimeURL = path => new URL(runtimeRoot + path, import.meta.url);
// Content bounds (with breathing room) of the published 800×600 IE home page.
// Revisit these bounds if the guest page is redesigned; other resolutions fit in full.
const PRESENTATION = Object.freeze({width:800,height:600,left:8,top:152,right:208,bottom:448});
// Keep the pointer away from IE's and Windows' auto-hide edges while presenting.
const PRESENTATION_EDGE_CROP = 8;
const abortError = () => Object.assign(new Error('Loading cancelled'), {code:'CANCELLED'});
const check = signal => {if(signal.aborted) throw abortError();};
async function readAsset(path, signal) {
    return during('Loading runtime',async()=>{
        const response = await fetch(runtimeURL(path), {signal});
        if(!response.ok) throw Object.assign(new Error(`HTTP ${response.status} ${response.statusText}`.trim()),{code:'HTTP_'+response.status});
        return response.arrayBuffer();
    },path);
}
const importRuntime=path=>during('Loading runtime',()=>import(runtimeURL(path)),path);
export async function loadRuntime(signal) {
    const [engine, disk, state, pointer, ...bytes] = await Promise.all([
        importRuntime('build/libv86.mjs'),
        importRuntime('build/disk/web/client.js'),
        importRuntime('src/browser/machine-state.js'),
        importRuntime('src/browser/direct-pointer.js'),
        ...['build/libv86.mjs','build/v86.wasm','bios/seabios.bin','bios/bochs-vgabios.bin'].map(p=>readAsset(p,signal)),
    ]);
    check(signal);
    const [hashes,module]=await Promise.all([
        during('Verifying runtime',()=>Promise.all(bytes.map(async b=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',b)),x=>x.toString(16).padStart(2,'0')).join('')))),
        during('Compiling runtime',()=>WebAssembly.compile(bytes[1]),'build/v86.wasm'),
    ]);check(signal);
    return {...engine,...disk,...state,...pointer,module,bios:bytes[2],vgaBios:bytes[3],compatibility:'my98-state-adapter-1:'+hashes.join(':')};
}
export class FutureSession {
    constructor() {
        this.prefetchPolicy={scope:'profile',maxAttempts:3,postRestoreBudgetMs:10000,windowPieces:8};
        this.runtimeAbort=new AbortController();this.attemptQueue=Promise.resolve();
        this.display=document.getElementById('display');
        this.panel=document.getElementById('loading');
        this.message=document.getElementById('status');
        this.retry=document.getElementById('retry');
        this.retry.onclick=()=>this.adapter?.failed ? this.retryDisk() : this.load();
        this.resize=()=>this.fit();window.addEventListener('resize',this.resize);
        this.visualResize=()=>{
            if((this.fittedZoom||this.panned) && window.visualViewport?.scale<=1.01)this.fit();
        };
        window.visualViewport?.addEventListener('resize',this.visualResize);
        this.gesture=()=>{this.machine?.speaker_adapter?.resume();};
        this.display.addEventListener('pointerdown',this.gesture,true);
        // The guest uses Pointer Events. Keep legacy touch handlers from seeing
        // these gestures without cancelling the browser's native pinch zoom.
        this.allowTouchZoom=event=>event.stopImmediatePropagation();
        for(const type of ['touchstart','touchmove','touchend','touchcancel'])
            this.display.addEventListener(type,this.allowTouchZoom,{capture:true,passive:true});
        this.allowWheelZoom=event=>{if(event.ctrlKey)event.stopImmediatePropagation();};
        this.display.addEventListener('wheel',this.allowWheelZoom,{capture:true,passive:true});
        this.input=guardPresentationInput({display:this.display,unlocked:()=>!!this.bridge?.exited,
            panBy:(dx,dy)=>this.panBy(dx,dy),
            getSession:()=>this.pointer?.enabled && this.machine?.is_running() &&
                !this.working && !this.destroyed && !this.display.hidden ? this.machine : null});
        this.leave=()=>{void this.destroy();};window.addEventListener('pagehide',this.leave);
    }
    status(text, error=false) {
        this.message.textContent=text;this.panel.hidden=!text;
        this.message.classList.toggle('error',error);
        this.retry.hidden=!error;this.retry.disabled=this.working;
    }
    showError(error,phase=this.phase) {
        console.error('Could not complete the request',error);
        this.status(errorMessage(error,phase),true);
    }
    panBy(dx,dy) {
        const visual=window.visualViewport,canvas=this.display.querySelector('canvas');
        if(!this.frame||!canvas||!visual||visual.scale<=1.01)return;
        const [width,height,left,top,edgeCrop]=this.frame;
        const crop=height*edgeCrop/canvas.height;
        // Keep the content reachable. A smaller surface can move within the
        // viewport; a larger one can move until either edge meets the viewport.
        const bound=(position,size,start,length)=>{
            const end=start+length-size;
            return Math.max(Math.min(start,end),Math.min(Math.max(start,end),position));
        };
        const nextLeft=bound(left+dx,width,visual.offsetLeft,visual.width);
        const nextTop=bound(top+crop+dy,height-2*crop,visual.offsetTop,visual.height)-crop;
        this.frame=[width,height,nextLeft,nextTop,edgeCrop];this.panned=true;
        this.display.style.left=nextLeft+'px';this.display.style.top=nextTop+'px';
    }
    fit() {
        const canvas=this.display.querySelector('canvas');if(!canvas||!this.machine)return;
        const visual=window.visualViewport;
        const zoomed=!!this.bridge?.exited && visual?.scale>1.01;
        const W=zoomed?visual.width:innerWidth,H=zoomed?visual.height:innerHeight;
        if(W<=0||H<=0||!canvas.width||!canvas.height)return;
        const aspect=this.machine.screen_get_aspect_ratio() || canvas.width/canvas.height;
        let width=Math.min(W,H*aspect),height=width/aspect;
        let left=(zoomed?visual.offsetLeft:0)+(W-width)/2;
        let top=(zoomed?visual.offsetTop:0)+(H-height)/2;
        let edgeCrop=0;
        const p=PRESENTATION;
        if(!this.bridge?.exited && canvas.width===p.width && canvas.height===p.height) {
            edgeCrop=PRESENTATION_EDGE_CROP;
            const margin=Math.min(24,W/4,H/4);
            const scale=Math.min(Math.max(1,Math.min(W/p.width,H/p.height)),
                (W-2*margin)/(p.right-p.left),(H-2*margin)/(p.bottom-p.top));
            width=p.width*scale;height=p.height*scale;
            left=Math.max((W-width)/2,margin-p.left*scale);top=(H-height)/2;
        }
        const frame=[width,height,left,top,edgeCrop];
        if(!this.frame || frame.some((value,index)=>value!==this.frame[index])) {
            this.input.reset();this.pointer?.release();
        }
        this.frame=frame;
        this.panned=false;
        this.fittedZoom=zoomed;
        this.display.style.width=width+'px';this.display.style.height=height+'px';
        this.display.style.left=left+'px';this.display.style.top=top+'px';
        // Clip the input surface too; the full canvas rect still maps guest coordinates.
        this.display.style.clipPath=edgeCrop ? `inset(${100*edgeCrop/canvas.height}% 0)` : 'none';
        const scaleX=width/canvas.width,scaleY=height/canvas.height;
        canvas.style.imageRendering=Number.isInteger(scaleX)&&Number.isInteger(scaleY)?'pixelated':'auto';
    }
    async createMachine(adapter,config,container,signal) {
        const r=this.runtime;
        let rejectInitialization;
        const vm=new r.V86({
            wasm_fn:async imports=>{
                try{return (await WebAssembly.instantiate(r.module,imports)).exports;}
                catch(error){queueMicrotask(()=>rejectInitialization?.(error));return new Promise(()=>{});}
            },
            memory_size:config.memory_size,vga_memory_size:config.vga_memory_size,
            bios:{buffer:r.bios},vga_bios:{buffer:r.vgaBios},hda:{disk_adapter:adapter},
            boot_order:config.boot_order,acpi:config.acpi,
            mac_address_translation:true,
            net_device:{type:'ne2k',relay_url:'wss://relay.widgetry.org/',mtu:1500},
            screen:{container,use_graphical_text:true},disable_speaker:false,
            disable_keyboard:false,autostart:false,
        });
        try {
            await new Promise((resolve,reject)=>{
                const timer=setTimeout(()=>finish(new Error('Windows initialization timed out.')),30000);
                const loaded=()=>finish(),failed=e=>finish(new Error(e.file_name||'Windows initialization failed.'));
                const abort=()=>finish(abortError());
                function finish(error){clearTimeout(timer);signal.removeEventListener('abort',abort);vm.remove_listener('emulator-loaded',loaded);vm.remove_listener('download-error',failed);error?reject(error):resolve();}
                rejectInitialization=finish;
                vm.add_listener('emulator-loaded',loaded);vm.add_listener('download-error',failed);
                signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();
            });
            return vm;
        } catch(error) {await vm.destroy().catch(()=>{});throw error;}
    }
    prepareRuntime() {
        if(!this.runtimePromise) {
            this.runtimePromise=during('Loading runtime',()=>loadRuntime(this.runtimeAbort.signal)).then(runtime=>this.runtime=runtime).catch(error=>{
                this.runtimePromise=undefined;throw error;
            });
        }
        return this.runtimePromise;
    }
    cancelAttempt() {
        this.input.reset();
        this.attempt?.controller.abort();
        this.attempt?.disk?.cancel();this.attempt?.disk?.terminate();
        this.pointer?.release();this.display.hidden=true;
    }
    async disposeSession() {
        this.input.reset();
        this.bridge?.destroy();this.bridge=undefined;
        this.pointer?.destroy();this.pointer=undefined;
        this.observer?.disconnect();this.observer=undefined;
        const machine=this.machine,adapter=this.adapter,disk=this.disk;
        this.machine=this.adapter=this.disk=undefined;
        this.frame=undefined;this.display.replaceChildren();this.display.hidden=true;
        this.fittedZoom=false;
        adapter?.dispose();disk?.terminate();
        if(machine)await machine.destroy().catch(()=>{});
    }
    async load() {
        if(this.working || this.destroyed)return;
        this.working=true;this.abort=new AbortController();const signal=this.abort.signal;
        this.timings={started:performance.now(),attempts:[]};
        this.phase='Preparing page';
        this.status('One moment…');
        try {
            this.cancelAttempt();await this.attemptQueue;await this.disposeSession();check(signal);
            this.attempt=undefined;this.publication=undefined;
            this.timings.runtimeStart=performance.now()-this.timings.started;
            const runtime=this.prepareRuntime().then(value=>{
                this.timings.runtimeReady=performance.now()-this.timings.started;return value;
            });
            // Config/resolution can fail before the runtime is awaited.
            runtime.catch(()=>{});
            this.phase='Loading configuration';
            const config=await during(this.phase,async()=>{
                const response=await fetch(new URL('./config.json',import.meta.url),{signal,cache:'no-store'});
                if(!response.ok)throw Object.assign(new Error(`HTTP ${response.status} ${response.statusText}`.trim()),{code:'HTTP_'+response.status});
                return response.json();
            },'build/future/config.json');check(signal);
            if(typeof config.readKey==='string' && config.readKey.startsWith('my98-ro-v1.'))throw new Error('This read key is outdated. Export a new read-only key.');
            const attempt={controller:new AbortController(),metrics:{selected:performance.now()-this.timings.started,phases:{}}};
            this.attempt=attempt;this.timings.attempts.push(attempt.metrics);
            this.timings.resolutionStart=performance.now()-this.timings.started;
            this.attemptQueue=this.attemptQueue.then(async()=>{
                this.phase='Loading runtime';
                await runtime;check(signal);check(attempt.controller.signal);
                await this.restorePublication(config,attempt);
            });
            await this.attemptQueue;check(signal);
        } catch(error) {
            const failure=errorContext(this.attempt?.publicationError||error,this.phase);
            try{this.cancelAttempt();await this.attemptQueue.catch(()=>{});await this.disposeSession();}
            catch(cleanupError){console.error('Session cleanup failed',cleanupError);}
            this.attemptQueue=Promise.resolve();
            if(!signal.aborted)this.showError(failure);
        } finally {this.working=false;this.retry.disabled=false;}
    }
    async publicationChanged(event,attempt) {
        if(!event.fatal || this.attempt!==attempt || attempt.controller.signal.aborted || this.destroyed)return;
        const failure=errorContext(Object.assign(new Error(event.error?.message||'The signed publication is no longer valid'),{
            code:event.error?.code||'PUBLICATION_CONFLICT'}),'Checking publication');
        attempt.publicationError=failure;attempt.controller.abort(failure);
        try{await this.disposeSession();}catch(error){console.error('Session cleanup failed',error);}
        if(this.attempt===attempt&&!this.destroyed)this.showError(failure);
    }
    async restorePublication(config,attempt) {
        const signal=attempt.controller.signal;let restored;
        attempt.downloading=true;attempt.downloaded=0;
        this.status('Getting ready...');
        try {
            this.phase='Starting disk worker';
            this.disk=await this.runtime.Slop86Disk.create({seeding:false,onPublication:event=>{void this.publicationChanged(event,attempt);},onProgress:p=>{
                if(signal.aborted)return;
                const phase=attempt.metrics.phases[p.phase]||={first:performance.now()-this.timings.started};
                Object.assign(phase,{last:performance.now()-this.timings.started,completed:p.completed,total:p.total});
                if(p.phase==='download-startup' && attempt.downloading && this.attempt===attempt && !this.destroyed &&
                    Number.isSafeInteger(p.total) && p.total>0 && Number.isSafeInteger(p.completed) && p.completed>=0 && p.completed<=p.total) {
                    if(attempt.downloadTotal!==undefined && attempt.downloadTotal!==p.total)return;
                    attempt.downloadTotal=p.total;attempt.downloaded=Math.max(attempt.downloaded,p.completed);
                    this.status(`Downloading...\n${(attempt.downloaded/1048576).toFixed(1)} / ${(p.total/1048576).toFixed(1)} MiB`);
                }
            }});check(signal);
            attempt.disk=this.disk;check(signal);
            this.phase='Opening publication';
            const description=await this.disk.openRemoteReadOnly({readKey:config.readKey,sources:config.sources,prefetchScope:"none"});check(signal);
            this.publication={publicKey:description.remote.publicKey,infoHash:description.remote.publicationInfoHash,sequence:description.remote.sequence};
            this.timings.resolutionFinal=performance.now()-this.timings.started;
            if(!description.remote?.stateInfoHash)throw new Error('The latest publication has no saved state.');
            const container=document.createElement('div');container.innerHTML='<div></div><canvas></canvas>';
            attempt.metrics.opened=performance.now()-this.timings.started;
            attempt.metrics.prefetchStarted=performance.now()-this.timings.started;
            this.phase='Loading saved state';
            restored=await this.runtime.restoreMachineState({disk:this.disk,input:{publication:true,prefetch:{...this.prefetchPolicy}},compatibility:this.runtime.compatibility,signal,
                createMachine:(adapter,machineConfig)=>{this.phase='Restoring Windows';attempt.metrics.prepared=performance.now()-this.timings.started;return during(this.phase,()=>this.createMachine(adapter,machineConfig,container,signal));},
                onDiskError:async error=>{
                    if(signal.aborted)return;
                    this.input.reset();
                    if(this.machine){this.pointer?.release();await this.machine.stop();}
                    if(!signal.aborted)this.showError(error,'Reading disk');
                },
            });
            check(signal);
            attempt.metrics.restored=performance.now()-this.timings.started;
            this.machine=restored.machine;this.adapter=restored.adapter;
            this.phase='Loading startup disk blocks';
            attempt.prefetchTask=this.disk.waitLoadPrefetch(restored.prefetchId);
            const prefetch=await attempt.prefetchTask;check(signal);
            attempt.metrics.prefetchFinished=performance.now()-this.timings.started;
            attempt.metrics.prefetch=prefetch;
            attempt.downloading=false;this.status('Almost there…');
            this.phase='Starting Windows';
            this.display.replaceChildren(...container.childNodes);
            this.display.querySelector('canvas').id='vga';
            this.pointer=this.runtime.setupDirectPointer({display:this.display,getSurface:()=>this.display.querySelector('canvas'),getMachine:()=>this.machine,focus:()=>this.display.focus({preventScroll:true})});
            this.bridge=attachMatrixBridge({machine:this.machine,surface:this.display.querySelector('canvas'),pointer:this.pointer,
                onExit:()=>{
                    if(signal.aborted)return;
                    this.fit();this.display.focus({preventScroll:true});
                },onError:error=>{if(!signal.aborted)this.showError(error,'Exit The Matrix');}});
            this.machine.add_listener('screen-set-size',this.resize);
            this.observer=new MutationObserver(this.resize);this.observer.observe(this.display.querySelector('canvas'),{attributes:true,attributeFilter:['width','height']});
            check(signal);
            this.machine.run();
            // Let the restored VGA frame render before exposing the surface.
            await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));check(signal);
            if(this.adapter.failed)throw this.adapter.error;
            this.display.hidden=false;this.fit();this.status('');
            attempt.metrics.visible=performance.now()-this.timings.started;
            this.phase='Running Windows';
        } catch(error) {
            attempt.downloading=false;
            if(restored && this.machine!==restored.machine) {await restored.machine.destroy().catch(()=>{});restored.adapter.dispose();}
            const failure=errorContext(attempt.publicationError||error,this.phase);
            try{await this.disposeSession();}catch(cleanupError){console.error('Session cleanup failed',cleanupError);}
            throw failure;
        }
    }
    async retryDisk() {
        if(this.working||this.destroyed)return;
        this.working=true;this.status('One moment…');
        this.phase='Retrying disk read';
        try{await this.adapter.retry();if(this.destroyed)return;this.machine.run();this.phase='Running Windows';this.status('');}
        catch(error){if(!this.destroyed)this.showError(error);}
        finally{this.working=false;this.retry.disabled=false;}
    }
    async destroy() {
        if(this.destroyed)return;this.destroyed=true;this.abort?.abort();this.runtimeAbort.abort();
        this.cancelAttempt();
        window.removeEventListener('resize',this.resize);window.removeEventListener('pagehide',this.leave);
        window.visualViewport?.removeEventListener('resize',this.visualResize);
        this.display.removeEventListener('pointerdown',this.gesture,true);this.retry.onclick=null;
        for(const type of ['touchstart','touchmove','touchend','touchcancel'])
            this.display.removeEventListener(type,this.allowTouchZoom,true);
        this.display.removeEventListener('wheel',this.allowWheelZoom,true);
        this.input.destroy();
        await this.attemptQueue.catch(()=>{});await this.disposeSession();
    }
}
export function start() {
    const session=new FutureSession();session.ready=session.load();return session;
}
