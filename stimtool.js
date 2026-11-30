// Online StimTool
// Written by James Touthang

require('dotenv').config();// Load environment variables
var cors = require('cors')

var express = require('express');
var bodyParser = require('body-parser');
var path = require('path');

var mysql = require('mysql2');

var serveIndex = require('serve-index');

const Json2csvParser = require('json2csv').Parser;

var exphbs = require('express-handlebars')
const expressSanitizer = require('express-sanitizer');

const pino = require('pino')
const logger = pino({ level: process.env.LOG_LEVEL || 'info' })


var app = express();

app.options('*', cors()) // include before other routes

// Add Access Control Allow Origin headers
app.use(cors())
// STUDIES//

// This is the Module for wave2
// var wave2 = require('./study/wave2/wave2');
// var wave2route = wave2.routes(app)

// // This is the Module for wave3
// var wave3 = require('./study/wave3/wave3');
// var wave3route = wave3.routes(app)

// // Module for mindReal
// var mindreal = require('./study/mindreal/mindreal');
// var mindrealroute = mindreal.routes(app)


// // Module for Cognitive Control
// var cognitive_control = require('./study/cognitive_control/cognitive_control');
// var cognitive_control_route = cognitive_control.routes(app)

var models = require('./models')

// Sync Database with the models
// models.sequelize.sync({ force: false }).then(function () {
//     logger.info('Database Connected for Models')
// }).catch(function (err) {
//     logger.error(err, 'Error connecting to Database')
// })

// Connecting to database
// var con = mysql.createConnection({
//     host: process.env.MYSQL_HOST,
//     user: process.env.MYSQL_USER,
//     password: process.env.MYSQL_PASSWORD,
//     database: process.env.MYSQL_DATABASE
// });

// Setup the configurations for CDN
// cloudinary.config({
//     cloud_name: keys.cloudinary.name,
//     api_key: keys.cloudinary.api_key,
//     api_secret: keys.cloudinary.api_secret
// });

// con.connect(function(err) {
//     if (!err)
//         logger.info('wave1 db is Connected');
//     else
//         logger.info('wave1 db connection err.');
// });


// Legacy result-saving routes (api.js) get a small body limit. Registered first: body-parser
// skips a body that is already parsed, so the 100 MB parsers below never handle these routes.
var legacyResults = require('./legacyresults.js')
app.use(legacyResults.SAVE_PATHS, legacyResults.saveBodyParsers())

// parse application/x-www-form-urlencoded
app.use(bodyParser.urlencoded({
    extended: true,
    parameterLimit: 1000000, // experiment with this parameter and tweak
    limit: '100mb'
}))

app.use(bodyParser.json({
    limit: '100mb',
    extended: true

}));

app.use(expressSanitizer()); // use for sanitizing data

// Gives each browser its save-session cookie when it loads a page: POST /save updates only the
// result files that this cookie (or the page's save_token) created. See datasave.js.
app.use(require('./datasave').saveSessionMiddleware())

app.use(express.static('public'));

// Directory listing of data/ (file names carry subject IDs, e.g. data/CANON/state/<subject>.json):
// staff only
app.use('/data', require('./authentication/basic.js'), serveIndex('data', {
    'icons': true,
    'index': true,
    'setHeaders': setHeaders
}));
//app.use(requestIp.mw());
function setHeaders(res, filepath) {
    res.setHeader('Content-Disposition', 'attachment; filename=' + path.basename(filepath));
}



// For Handlebars
// Allows for logical coniditions in handlebards
const isEqualHelperHandlerbar = function (a, b, opts) {
    if (a === b) {
        return opts.fn(this)
    } else {
        return opts.inverse(this)
    }
}

app.engine('hbs', exphbs.engine({
    extname: '.hbs',
    defaultLayout: false,
    // handlebars: allowInsecurePrototypeAccess(Handlebars),
    helpers: {
        if_equal: isEqualHelperHandlerbar
    }
}))

app.set('view engine', '.hbs')
app.set('views', './views')



// Google Calendar API key for the TLFB survey calendar, read from keys.json
var googleCalendarApiKey = ''
try {
    googleCalendarApiKey = require('./keys.json').google.calendar_api_key
} catch (err) {
    logger.error(err, 'Could not load google.calendar_api_key from keys.json')
}
app.get('/api/keys/google-calendar', function (req, res) {
    res.json({ googleCalendarApiKey: googleCalendarApiKey })
})

var stimToolAPiRoute = require('./stimtoolapi.js')(app)
var authRoute = require('./routes/auth.js')(app)
var canonRoute = require('./canonapi.js')(app) // before api.js, which ends with a catch-all route
var apiRoute = require('./api.js')(app)

// Must come after every route: an error in one request becomes a 500 for that request only
app.use(require('./pages.js').handleRouteError)

// Last resort for an exception or rejection that escapes every handler (a bug in some async
// callback). This single process serves every participant, so log it and keep serving rather
// than drop all in-flight requests and uploads.
process.on('uncaughtException', function (err) {
    logger.fatal(err, 'uncaught exception; continuing to serve')
})
process.on('unhandledRejection', function (reason) {
    logger.error(reason, 'unhandled promise rejection')
})

 /// IGNORE EVERYTHING AFTER HERE
var server = app.listen(process.env.PORT, function () {
    logger.info('NODE_ENV: ' + process.env.NODE_ENV)
    logger.info('listening on port: ' + process.env.PORT.toString())
});



// Module Exports
module.exports = app
