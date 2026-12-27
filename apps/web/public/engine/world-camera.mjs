import {PerspectiveCamera, WebGPUCoordinateSystem, Matrix4, Quaternion, Vector3} from 'three/webgpu';

// A world-space camera advances between simulation snapshots. The lens and pose
// remain separate, so depth, lighting and actor placement share one coordinate system.
export class WorldCamera extends PerspectiveCamera {
  constructor() {
    super(40, 1, 1, 32768);
    this.matrixAutoUpdate = false;this.matrixWorldAutoUpdate = false;
    this.previousPosition = new Vector3();this.nextPosition = new Vector3();
    this.previousRotation = new Quaternion();this.nextRotation = new Quaternion();
    this.nextScale = new Vector3(1,1,1);this.targetMatrix = new Matrix4();
    this.frame = -1;
    // how many times wider than the game's 4:3 view the drawn field is (the game window's width, the same height):
    // the projection keeps the game's lens and only shows more at the sides; ray() and the label points take and give
    // the game's top-screen coordinates (u, v in 0..1 over the 4:3 top screen).
    this.widen = 1;
  }
  setSnapshot(view, coordinateSystem, blend = 1) {
    this.coordinateSystem = coordinateSystem;
    if (view.frame !== this.frame || view.epoch !== this.epoch) {
      const fresh = this.frame < 0 || view.epoch !== this.epoch;
      this.previousPosition.copy(this.nextPosition);this.previousRotation.copy(this.nextRotation);
      this.previousProjection = this.nextProjection || view.projection;
      this.previousYaw = this.nextYaw ?? view.yaw;
      this.nextProjection = view.projection;this.nextYaw = view.yaw;
      this.targetMatrix.fromArray(view.cameraMatrix).invert().decompose(this.nextPosition,this.nextRotation,this.nextScale);
      if (fresh || this.previousPosition.distanceToSquared(this.nextPosition) > 512*512) {
        this.previousPosition.copy(this.nextPosition);this.previousRotation.copy(this.nextRotation);
        this.previousProjection = this.nextProjection;this.previousYaw = this.nextYaw;
      }
      this.frame = view.frame;this.epoch = view.epoch;
    }
    this.position.lerpVectors(this.previousPosition,this.nextPosition,blend);
    this.quaternion.slerpQuaternions(this.previousRotation,this.nextRotation,blend);
    this.scale.copy(this.nextScale);
    this.matrixWorld.compose(this.position,this.quaternion,this.scale);
    this.matrixWorldInverse.copy(this.matrixWorld).invert();
    this.snapshotProjection ||= new Float32Array(16);
    for(let i=0;i<16;i++)this.snapshotProjection[i]=this.previousProjection[i]+(this.nextProjection[i]-this.previousProjection[i])*blend;
    const p=this.snapshotProjection;
    this.near=p[14]/(p[10]-1);this.far=p[14]/(p[10]+1);
    this.fov=2*Math.atan(1/p[5])*180/Math.PI;this.aspect=p[5]/p[0];
    const delta=Math.atan2(Math.sin(this.nextYaw-this.previousYaw),Math.cos(this.nextYaw-this.previousYaw));
    this.yaw=this.previousYaw+delta*blend;
    this.updateProjectionMatrix();
  }
  updateProjectionMatrix() {
    if (!this.snapshotProjection) {super.updateProjectionMatrix();return;}
    this.projectionMatrix.fromArray(this.snapshotProjection);
    if (this.widen !== 1) {
      const e = this.projectionMatrix.elements;
      for (let i = 0; i < 16; i += 4) e[i] /= this.widen;
    }
    if (this.coordinateSystem === WebGPUCoordinateSystem) {
      const e = this.projectionMatrix.elements;
      for (let i = 0; i < 16; i += 4) e[i + 2] = (e[i + 2] + e[i + 3]) * 0.5;
    }
    this.projectionMatrixInverse.copy(this.projectionMatrix).invert();
  }
  ray(u, v) {
    // Pick through the displayed, interpolated camera. WebGPU's near clip
    // plane is zero; WebGL's is minus one.
    const x=(2*u-1)/this.widen,y=1-2*v,near=this.coordinateSystem===WebGPUCoordinateSystem?0:-1;
    return [new Vector3(x,y,near).unproject(this).toArray(),new Vector3(x,y,1).unproject(this).toArray()];
  }
}
