const Clock=Date,t=Date.parse(process.env.CLOCK || '2027-01-01T16:00:00Z');
global.Date=class extends Clock{constructor(...args){super(...(args.length?args:[t]))}static now(){return t}};
