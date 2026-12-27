"use strict";
// v1.01.9: compact public-facing title and 15% title reduction.
// v1.01.8: continuous pastel legend header and restored dark threshold labels; unchanged station/data logic. Independent Apache ECharts implementation. No NOAA site code copied.
const $=id=>document.getElementById(id);
const query=new URLSearchParams(location.search);const raw=(query.get('station')||'NWPR1').trim().toUpperCase();
const embedded=query.get('embed')==='1'&&query.get('compact')!=='0';
const publicName=(query.get('name')||'').trim().replace(/^(?:NOAA|USGS)\s*[-–—]\s*/i,'').trim();
// Scale the existing compact heading, including external stylesheet sizing.
function sizeCompactTitle(){if(!embedded)return;const t=$('stationName');t.style.removeProperty('font-size');const px=parseFloat(getComputedStyle(t).fontSize);if(Number.isFinite(px))t.style.setProperty('font-size',`${px*.85}px`,'important');}
sizeCompactTitle();window.addEventListener('resize',sizeCompactTitle);
const expandedUrl=new URL(location.href);expandedUrl.searchParams.delete('embed');expandedUrl.searchParams.delete('compact');$('expand').href=expandedUrl.href;
if(embedded)document.querySelector('.hint').textContent='Drag navigator handles to zoom or use Zoom presets';
const id=raw.replace(/^NWS(?=[A-Z0-9]{5}$)/,'');const valid=/^[A-Z0-9]{5,8}$/.test(id);
const url='https://api.water.noaa.gov/nwps/v1/gauges/'+encodeURIComponent(id);
const official='https://water.noaa.gov/gauges/'+id.toLowerCase()+'#hg=official';
$('official').href=official;$('officialFooter').href=official;$('dataLink').href=url+'/stageflow';
let chart=null, meta=null, observed=null, predicted=null, fullObs=[], fullForecast=[], lastCutoff=null, zoomWindow=null, metric='primary';
let retrieval=0, errorLogged=false;
// Match the visible upper flood band: the mark areas are drawn at 40%
// opacity over a white grid. Never add a non-existent flood category.
const COMPACT_GRID={left:53,right:24,top:28,bottom:38};
const FLOOD_BAND_OPACITY=.4;
function legendBandColor(cats,yMax,showFlood){
 const top=showFlood?cats.filter(c=>c.value<yMax).at(-1):null;
 if(!top)return '#ffffff';
 const rgb=[1,3,5].map(i=>Math.round(255*(1-FLOOD_BAND_OPACITY)+parseInt(top.color.slice(i,i+2),16)*FLOOD_BAND_OPACITY));
 return '#'+rgb.map(n=>n.toString(16).padStart(2,'0')).join('');
}
// Header sits immediately above the actual plot rectangle and is decoration
// only. It neither extends the stage axis nor changes flood band thresholds.
let compactLegendFill='#ffffff';
function compactLegendHeader(width){
 return {id:'compactLegendHeader',type:'rect',left:COMPACT_GRID.left,top:4,z:-1,silent:true,
  shape:{x:0,y:0,width:Math.max(0,width-COMPACT_GRID.left-COMPACT_GRID.right),height:COMPACT_GRID.top-4},
  style:{fill:compactLegendFill}};
}
function resizeChart(){
 if(!chart)return;
 chart.resize();
 if(embedded)chart.setOption({graphic:[compactLegendHeader(chart.getWidth())]});
 requestAnimationFrame(updateWatermarks);
}
const fmtTime=t=>new Date(t).toLocaleString('en-US',{timeZone:'America/New_York',month:'short',day:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'short'});
function warn(msg){$('warning').hidden=false;$('warning').textContent=embedded?'NOAA data unavailable or could not be refreshed.':msg;$('warning').title=msg;}
function clearWarn(){$('warning').hidden=true;$('warning').textContent='';}
async function fetchJson(u){const r=await fetch(u,{cache:'no-store',headers:{Accept:'application/json'}});if(!r.ok)throw Error('NOAA HTTP '+r.status+' for '+u);return r.json();}
// RiverWise-derived value/series validation; original copyright and MIT license retained.
function numeric(v){if(v==null||v==='')return null;let n=Number(v);return Number.isFinite(n)&&n>-900?n:null;}
function points(p){let array=Array.isArray(p?.data)?p.data:Array.isArray(p?.values)?p.values:Array.isArray(p)?p:[];
 return array.map(v=>{let t=Date.parse(v.validTime??v.time??v.timestamp??v.dateTime);let value=v.primary??v.stage; if(value&&typeof value==='object')value=value.value??value.stage;return [t,numeric(value)];}).filter(p=>Number.isFinite(p[0])&&p[1]!=null).sort((a,b)=>a[0]-b[0]);}
function categories(m){const c=m?.flood?.categories??m?.floodCategories??{};return [['action','Action','#f3eb9d'],['minor','Minor Flood','#fce3b9'],['moderate','Moderate Flood','#f6c4b9'],['major','Major Flood','#edc6ef']].map(([k,label,color])=>{let o=c[k];let value=numeric(o&&typeof o==='object'?o.stage??o.primary:o);return {key:k,label,color,value};}).filter(x=>x.value!=null).sort((a,b)=>a.value-b.value);}
function chartData(){fullObs=points(observed);const forecastRaw=points(predicted);lastCutoff=fullObs.length?fullObs[fullObs.length-1][0]:null;
 fullForecast=lastCutoff==null?forecastRaw:forecastRaw.filter(p=>p[0]>lastCutoff);
 if(lastCutoff!=null&&fullForecast.some(p=>p[0]<=lastCutoff))throw Error('Observed/forecast overlap invariant');
 return [fullObs,fullForecast];}
function limits(data,cat){let vals=data.flatMap(arr=>arr.map(p=>p[1]));if($('scaleFlood').checked)vals.push(...cat.map(c=>c.value));const low=Math.min(...vals),high=Math.max(...vals),span=Math.max(.1,high-low);return [low-span*.1,high+span*.1];}
function bounds(){const data=fullObs.concat(fullForecast);if(!data.length)return null;return [Math.min(...data.map(p=>p[0])),Math.max(...data.map(p=>p[0]))];}
function clampWindow(start,end){const b=bounds();if(!b)return null;const [lo,hi]=b;const total=Math.max(hi-lo,3600000);let width=Math.min(Math.max(end-start,3600000),total);start=Math.max(lo,Math.min(start,hi-width));return [start,start+width];}
function setupZoomWindow(){const b=bounds();if(!b)return;
 if(zoomWindow===null){const [low,high]=b;const cutoff=lastCutoff??high;
 // Native-inspired starting view: observed history on left and future forecast on right.
 const start=Math.max(low,cutoff-3*864e5),end=Math.min(high,cutoff+3*864e5);
 zoomWindow=clampWindow(start,end>start?end:high);
 }else{zoomWindow=clampWindow(...zoomWindow);}}
function setTimeWindow(start,end){if(!chart)return;const next=clampWindow(start,end);if(!next)return;zoomWindow=next;
 // Update the live ECharts axis range without replacing the chart instance or resetting navigator state.
 chart.dispatchAction({type:'dataZoom',dataZoomId:'navigator',startValue:next[0],endValue:next[1]});
 chart.dispatchAction({type:'dataZoom',dataZoomId:'wheel',startValue:next[0],endValue:next[1]});
}
// Keep the NOAA seal fixed at the plot midpoint; tie "Official Forecast" to the
// visible intersection of the forecast time domain and the current x-axis window.
// This only moves decoration: chart coordinates and NOAA values are never changed.
function updateWatermarks(){
 if(!chart)return;
 const emblem=document.querySelector('.noaa-plot-watermark');
 const label=$('forecastWatermark');
 const plot=document.getElementById('chart');
 if(!emblem||!label||!plot)return;
 const model=chart.getModel();const grid=model?.getComponent('grid',0)?.coordinateSystem;
 const axis=model?.getComponent('xAxis',0)?.axis;
 if(!grid||!axis){label.style.display='none';return;}
 const rect=grid.getRect();const extent=axis.scale.getExtent();
 if(!extent||!extent.every(Number.isFinite)||extent[1]<=extent[0]){label.style.display='none';return;}
 // ECharts pixels are relative to the chart element, which fills chart-container.
 const diameter=Math.max(0,Math.min(315,rect.height*.90,rect.width*.36));
 emblem.style.width=diameter+'px';emblem.style.height=diameter+'px';
 emblem.style.left=(rect.x+rect.width/2-diameter/2)+'px';
 emblem.style.top=(rect.y+rect.height/2-diameter/2)+'px';
 if(!fullForecast.length){label.style.display='none';return;}
 const firstFuture=fullForecast[0][0];
 const start=Math.max(extent[0],firstFuture);const end=Math.min(extent[1],fullForecast[fullForecast.length-1][0]);
 if(end<=start){label.style.display='none';return;}
 const x1=chart.convertToPixel({xAxisIndex:0},start);
 const x2=chart.convertToPixel({xAxisIndex:0},end);
 const left=Math.max(rect.x,Math.min(x1,x2)),right=Math.min(rect.x+rect.width,Math.max(x1,x2));
 if(!Number.isFinite(left)||!Number.isFinite(right)||right-left<8){label.style.display='none';return;}
 label.style.display='block';label.style.left=left+'px';label.style.top=rect.y+'px';
 label.style.width=(right-left)+'px';label.style.height=rect.height+'px';
 // Center the wording in the *visible forecast*, not in the browser viewport.
 label.firstElementChild.style.left='50%';
}
function render(preserve=true){if(!window.echarts){warn('The chart library did not load. Check the internet connection and JavaScript CDN.');return;}
 const [obs,fc]=chartData();if(!obs.length&&!fc.length){warn('NOAA returned no usable observed or forecast stage data for this station.');return;}
 const all=obs.concat(fc);const minX=Math.min(...all.map(p=>p[0])),maxX=Math.max(...all.map(p=>p[0]));const cats=categories(meta);
 if(!preserve)zoomWindow=null;setupZoomWindow();const [yMin,yMax]=limits([obs,fc],cats);
 if(!chart)chart=echarts.init($('chart'),null,{renderer:'canvas'});
 const markLines=[];if(lastCutoff!=null)markLines.push({name:'Observation / forecast boundary',xAxis:lastCutoff,lineStyle:{color:'#0579ad',width:1.4,type:'dashed'},label:{formatter:'Latest observation',position:'insideEndTop',color:'#246685',fontSize:10}});
 const marks=$('showFlood').checked?cats.map(c=>[{name:c.label+' '+c.value+' ft',yAxis:c.value,lineStyle:{color:'#8e776f',width:1},label:{formatter:c.label+' '+c.value+' ft',position:'insideStartTop',fontSize:13,...(embedded?{color:'#333',textBorderWidth:0}:{})}}]):[];
 const pieces=[];if($('showFlood').checked){for(let i=0;i<cats.length;i++){pieces.push([{yAxis:cats[i].value,itemStyle:{color:cats[i].color,opacity:FLOOD_BAND_OPACITY}},{yAxis:i+1<cats.length?cats[i+1].value:yMax}]);}}
 if(embedded)compactLegendFill=legendBandColor(cats,yMax,$('showFlood').checked);
 const opt={animation:false,backgroundColor:embedded?'#002033':'#fff',
 ...(embedded?{graphic:[compactLegendHeader(chart.getWidth())]}:{}),
 grid:[embedded?{...COMPACT_GRID,show:true,backgroundColor:'#fff',borderWidth:0}:{left:74,right:32,top:45,bottom:150}],legend:{top:4,data:fc.length?['Observed','Forecast']:['Observed'],selectedMode:false,textStyle:{fontSize:13,...(embedded?{color:'#333',textBorderWidth:0}:{})}},tooltip:{trigger:'axis',axisPointer:{type:'cross'},formatter:xs=>xs.map(x=>x.marker+' '+x.seriesName+': '+Number(x.value[1]).toFixed(2)+' ft').join('<br>')+'<br>'+fmtTime(xs[0].value[0])},
 xAxis:[{type:'time',...(embedded?{splitNumber:4}:{}),axisLabel:{...(embedded?{hideOverlap:true,fontSize:13,color:'#fff'}:{}),formatter:v=>new Date(v).toLocaleString('en-US',{timeZone:'America/New_York',month:'short',day:'numeric',hour:'numeric'})},axisLine:{lineStyle:{color:embedded?'#fff':'#8294a5'}},axisTick:{show:true}}],yAxis:[{type:'value',name:'Tide / River Stage (ft)',nameLocation:'middle',nameGap:embedded?38:50,...(embedded?{axisLabel:{color:'#fff'},nameTextStyle:{color:'#fff'}}:{}),min:yMin,max:yMax,splitLine:{lineStyle:{color:'#d9e1e7'}}}],
 dataZoom:[{id:'wheel',type:'inside',xAxisIndex:0,filterMode:'none',zoomOnMouseWheel:false,moveOnMouseWheel:!embedded,moveOnMouseMove:false,minValueSpan:3600000,startValue:zoomWindow[0],endValue:zoomWindow[1]},{id:'navigator',type:'slider',show:!embedded,xAxisIndex:0,filterMode:'none',bottom:embedded?20:38,height:embedded?40:58,showDataShadow:true,showDetail:true,handleSize:20,brushSelect:false,startValue:zoomWindow[0],endValue:zoomWindow[1]}],
 toolbox:{show:!embedded,right:24,top:0,feature:{restore:{show:true},saveAsImage:{show:true,title:'Save hydrograph as PNG',pixelRatio:2}}},
 series:[{name:'Observed',type:'line',data:obs,showSymbol:false,symbol:'circle',lineStyle:{color:'#1766b0',width:2.8},itemStyle:{color:'#1766b0'},connectNulls:false,markLine:{silent:true,symbol:'none',data:markLines.concat(marks.map(row=>row[0]))},markArea:{silent:true,data:pieces}},{name:'Forecast',type:'line',data:fc,showSymbol:false,lineStyle:{color:'#8c40a8',width:2.5},itemStyle:{color:'#8c40a8'},connectNulls:false}]};
 chart.setOption(opt,true);
 requestAnimationFrame(updateWatermarks);
 chart.off('datazoom');chart.on('datazoom',()=>{const axis=chart.getModel()?.getComponent('xAxis',0)?.axis;
 if(!axis)return;const ext=axis.scale.getExtent();if(ext.length===2&&ext.every(Number.isFinite)&&ext[1]>ext[0])zoomWindow=[...ext];requestAnimationFrame(updateWatermarks);});
 chart.off('finished');chart.on('finished',updateWatermarks);
 $('handoff').textContent=lastCutoff==null?'No observations available':('Last observation: '+fmtTime(lastCutoff)+(fc.length?' · First forecast: '+fmtTime(fc[0][0]):' · No forecast available'));
 $('compactSummary').textContent='Latest: '+(lastCutoff==null?'No observations':new Date(lastCutoff).toLocaleString('en-US',{timeZone:'America/New_York',year:'numeric',month:'short',day:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'short'}))+(fc.length?' | Forecast available':' | No forecast available');
 $('seriesCount').textContent=obs.length+' observations / '+fc.length+' future forecast values';
}
async function reload(){const token=++retrieval;clearWarn();$('loaded').textContent='Requesting live NOAA data…';
 if(!valid){warn('Invalid station ID; expected 5–8 letters/digits.');return;}
 try{const [m,o,f]=await Promise.all([fetchJson(url),fetchJson(url+'/stageflow/observed'),fetchJson(url+'/stageflow/forecast').catch(e=>{console.warn('NOAA forecast unavailable:',e);return null;})]);if(token!==retrieval)return;meta=m;observed=o;predicted=f;
 $('title').textContent=m.name||'NOAA gauge '+id;$('subtitle').textContent='NOAA '+id+' · National Water Prediction Service';$('stationName').textContent=(embedded&&publicName)||m.name||'Gauge '+id;
 $('stationInfo').textContent='NWSLI '+id+' · NOAA official forecast data (if provided) · Independent chart rendering · Datum/units require station verification';
 $('loaded').textContent='Retrieved '+fmtTime(Date.now());render(true);
 }catch(e){warn('Cannot load verified NOAA gauge data: '+e.message+'. Use the official NOAA link for current conditions.');$('loaded').textContent='Live NOAA data unavailable';}}
for(const b of document.querySelectorAll('[data-zoom]'))b.addEventListener('click',()=>{const limits=bounds();if(!limits||!chart)return;
 const [low,high]=limits;const value=b.dataset.zoom;
 if(value==='all'){setTimeWindow(low,high);return;}
 const duration=Number(value)*864e5;if(!Number.isFinite(duration)||duration<=0)return;
 // Anchor presets at latest observed value when a forecast exists; show observations and the nearby forecast.
 const center=lastCutoff??high;setTimeWindow(center-duration/2,center+duration/2);
});
$('scaleFlood').addEventListener('change',()=>render(true));$('showFlood').addEventListener('change',()=>render(true));$('refresh').addEventListener('click',reload);
$('print').addEventListener('click',()=>window.print());$('downloadCSV').addEventListener('click',()=>{if(!fullObs.length&&!fullForecast.length)return;let rows=[['type','timestamp_utc','stage_ft'],...fullObs.map(p=>['observed',new Date(p[0]).toISOString(),p[1]]),...fullForecast.map(p=>['forecast',new Date(p[0]).toISOString(),p[1]])];let blob=new Blob([rows.map(r=>r.join(',')).join('\r\n')],{type:'text/csv'});let a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download=id+'_hydrograph.csv';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),500);});
setInterval(()=>{if($('autoRefresh').checked&&!document.hidden)reload();},300000);window.addEventListener('resize',resizeChart);
if(embedded&&window.ResizeObserver){const observer=new ResizeObserver(resizeChart);observer.observe($('chart'));}
reload();
