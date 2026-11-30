'use strict';
const {parentPort,workerData}=require('node:worker_threads');
const {pageData,parseSearch}=require('./public-web');
try { const {kind,data,max}=workerData; parentPort.postMessage({ok:true,value:kind==='page'?pageData(data):parseSearch(kind,data.html,max)}); }
catch {parentPort.postMessage({ok:false});}
