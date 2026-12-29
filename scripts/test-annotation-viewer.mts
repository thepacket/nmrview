import assert from 'node:assert/strict';
import { measureAnnotation, type NiiVue, type VectorAnnotation } from '@niivue/niivue';
import type { AnnotationHandle } from '../lib/annotation-store.ts';
import { validateAnnotations, type AnnotationRecord } from '../lib/annotations.ts';
import { bindAnnotationViewer, fromMeasurement, toMeasurement } from '../lib/annotation-viewer.ts';
let record:AnnotationRecord={format:'nmrview-annotations',version:1,source:'scan',grid:'grid',name:'scan',dimensions:[2,2,2],frames:2,updatedAt:new Date().toISOString(),notes:'',labels:[],measurements:[],bitmap:null};
const listeners=new Set<(r:AnnotationRecord)=>void>();
const handle={get:()=>record,update:(value:AnnotationRecord)=>{record=validateAnnotations(value,value.bitmap);for(const l of [...listeners])l(record);},subscribe:(l:(r:AnnotationRecord)=>void)=>{listeners.add(l);return ()=>listeners.delete(l);},close:()=>{}} as AnnotationHandle;
// Oblique grid: voxel k also depends on x, so an axial slice is tilted in mm.
const mm2vox=([x,y,z]:number[])=>[x,y,z+0.5*x];
const style={fillColor:[1,0,0,1],strokeColor:[1,0,0,1],strokeWidth:1} as NiiVue['annotationStyle'];
class Fake extends EventTarget {
 volumes=[{frame4D:0,dimsRAS:[3,2,2,2]}];annotations:VectorAnnotation[]=[];annotationStyle=style;
 drawingVolume:{img:Uint8Array}|null=null;drawIsEnabled=false;mm2vox=mm2vox;
 emit(type:string,detail:object){this.dispatchEvent(Object.assign(new Event(type),{detail}));}
 replaceAnnotations(ids:string[],added:VectorAnnotation[]){this.annotations=[...this.annotations.filter(a=>!ids.includes(a.id)),...added];this.emit('annotationChanged',{action:'replace',added:added.map(a=>a.id)});}
 createEmptyDrawing(){this.drawingVolume={img:new Uint8Array(8)};this.drawIsEnabled=true;this.emit('drawingChanged',{action:'create'});}
 closeDrawing(){this.drawingVolume=null;this.drawIsEnabled=false;this.emit('drawingChanged',{action:'close'});}
 refreshDrawing(){}
 draw(a:VectorAnnotation){this.annotations.push(a);this.emit('annotationChanged',{action:'draw',added:[a.id]});}
}
const viewer=(n:Fake)=>n as unknown as NiiVue;
const main=new Fake(),comparison=new Fake();const errors:string[]=[];
const unbindMain=bindAnnotationViewer(viewer(main),handle,()=>{},e=>errors.push(e));
const unbindComparison=bindAnnotationViewer(viewer(comparison),handle,()=>{},e=>errors.push(e));
const line=()=>measureAnnotation([[0,0,0],[2,0,-1]],0,style)!;
main.draw(line());
assert.equal(comparison.annotations.length,1,'measurement reaches other viewer');
const distance=record.measurements[0].value;
assert.ok('distance' in distance);
assert.deepEqual(distance.endMM,[2,0,-1],'depth follows the tilted slice');
const corner=measureAnnotation([[1,0,-0.5],[0,0,0],[0,1,0]],0,style)!;
const angle=toMeasurement(viewer(main),corner);
assert.ok('angle' in angle);
assert.deepEqual(angle.secondLineMM,{start:[0,0,0],end:[0,1,0]});
assert.equal(fromMeasurement(viewer(main),angle)!.stats!.angle,90);
const farFace=measureAnnotation([[0,0,1.5],[1,0,1]],0,style)!;
assert.equal(toMeasurement(viewer(main),farFace).sliceIndex,1,'the far face belongs to the last slice');
comparison.volumes[0].frame4D=1;comparison.emit('frameChange',{});
assert.equal(comparison.annotations.length,0,'other frame hides measurement');
main.drawingVolume={img:new Uint8Array([0,1,0,0,0,0,0,0])};main.emit('drawingChanged',{action:'stroke'});
const [mainLabels,otherLabels]=[main.drawingVolume!.img,comparison.drawingVolume!.img];
assert.deepEqual(otherLabels,mainLabels);
assert.notEqual(otherLabels,mainLabels,'renderer buffers independent');
assert.equal(comparison.drawIsEnabled,false,'restoring labels leaves the pen off');
mainLabels[1]=0;
assert.equal(record.bitmap![1],1,'record detached from mutable renderer');
handle.update({...record,bitmap:null});
assert.equal(main.drawingVolume,null);
assert.equal(comparison.drawingVolume,null);
assert.equal(errors.length,0,'drawing notifications do not recurse');
unbindMain();unbindComparison();
assert.equal(listeners.size,0);
main.draw(line());
assert.equal(record.measurements.length,1,'disposed binding ignores drawing');
const rebound=bindAnnotationViewer(viewer(main),handle,()=>{},e=>errors.push(e));
main.volumes=[];
main.draw(line());
assert.equal(record.measurements.length,1,'old binding cannot annotate a replacement scan');
rebound();
console.log('PASS: shared measurements and labels, oblique depth, per-frame visibility, buffer isolation, callback-loop prevention, disposal and replaced-volume isolation.');
