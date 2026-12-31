export default {
    async fetch(request, env, ctx) {
        return await handleRequest(request, env, ctx)
    }
}

// Modified from https://itty.dev/itty-router/routers/router
class Router {
    #base
    #routes = []
    #before
    #onError
    #after

    constructor({ base = "", before = [], catch: onError, finally: after = [] } = {}) {
        this.#base = base
        this.#before = before
        this.#onError = onError
        this.#after = after

        return new Proxy(this, {
            get: (target, prop, receiver) => {
                if (typeof prop !== "string" || prop === "then" || prop in target) {
                    return Reflect.get(target, prop, receiver)
                }

                return (path, ...handlers) => {
                    target.#add(prop, path, handlers)
                    return receiver
                }
            }
        })
    }

    #add(method, path, handlers) {
        const formattedPath = (this.#base + path).replace(/\/+(\/|$)/g, "$1")
        const regex = RegExp(
            `^${formattedPath
                .replace(/(\/?\.?):(\w+)\+/g, "($1(?<$2>[^]+))")
                .replace(/(\/?\.?):(\w+)/g, "($1(?<$2>[^$1/]+?))")
                .replace(/\./g, "\\.")
                .replace(/(\/?)\*/g, "($1.*)?")}/*$`
        )

        this.#routes.push([method.toUpperCase(), regex, handlers, formattedPath])
    }

    async #dispatch(request, url, args) {
        for (const middleware of this.#before) {
            const response = await middleware(request.proxy ?? request, ...args)
            if (response != null) { return response }
        }

        for (const [method, regex, handlers, rawPath] of this.#routes) {
            if (method !== request.method && method !== "ALL") { continue }

            const match = url.pathname.match(regex)
            if (!match) { continue }

            request.params = match.groups || {}
            request.route = rawPath

            for (const handler of handlers) {
                const response = await handler(request.proxy ?? request, ...args)
                if (response != null) { return response }
            }
        }
    }

    fetch = async (request, ...args) => {
        let response
        const url = new URL(request.url)
        const query = request.query = { __proto__: null }

        for (const [key, value] of url.searchParams) {
            query[key] = query[key] ? [].concat(query[key], value) : value
        }

        try {
            response = await this.#dispatch(request, url, args)
        } catch (error) {
            if (!this.#onError) { throw error }
            response = await this.#onError(error, request.proxy ?? request, ...args)
        }

        try {
            for (const finalize of this.#after) {
                response = await finalize(response, request.proxy ?? request, ...args) ?? response
            }
        } catch (error) {
            if (!this.#onError) { throw error }
            response = await this.#onError(error, request.proxy ?? request, ...args)
        }

        return response
    }
}

class Middleware {
    constructor() {}

    basicAuth = (request, { basicAuth }) => {
        if (!util.validateBasicAuth(request, basicAuth)) {
            return new Response('Unauthorized', {
                status: 401,
                headers: {
                    'content-type': 'text/plain',
                    'WWW-Authenticate': 'Basic realm="Bark"',
                }
            })
        }
    }

    corsPreflight = (request) => {
        if (request.method === 'OPTIONS') {
            return new Response(null, { status: 204 })
        }
    }

    cors = (response, request) => {
        if (!response) {
            return response
        }

        const origin = request.headers.get('Origin')
        if (!origin) {
            return response
        }

        response.headers.set('Access-Control-Allow-Origin', '*')

        if (request.method === 'OPTIONS') {
            response.headers.set('Access-Control-Allow-Methods', 'GET,POST,HEAD,PUT,DELETE,PATCH')

            const requestHeaders = request.headers.get('Access-Control-Request-Headers')
            if (requestHeaders) {
                response.headers.set('Access-Control-Allow-Headers', requestHeaders)
            }

            response.headers.append('Vary', 'Origin')
            response.headers.append('Vary', 'Access-Control-Request-Method')
            response.headers.append('Vary', 'Access-Control-Request-Headers')
        } else {
            response.headers.append('Vary', 'Origin')
            response.headers.set('Access-Control-Expose-Headers', 'Mcp-Session-Id')
        }

        return response
    }
}

const middleware = new Middleware()

const router = new Router({
    before: [middleware.corsPreflight],
    catch: (error) => {
        return new Response(JSON.stringify({
            'code': 500,
            'message': `${error}`,
            'timestamp': util.getTimestamp(),
        }), {
            status: 500,
            headers: {
                'content-type': 'application/json',
            }
        })
    },
    finally: [middleware.cors],
})

router
    .all('/', (request, { realPathname }) => {
        if (realPathname !== '/') {
            return undefined
        }
        return new Response('ok', {
            status: 200,
            headers: {
                'content-type': 'text/plain',
            }
        })
    })
    .all('/register', async (request, { handler, searchParams }) => {
        const contentType = (request.headers.get('content-type') || '').toLowerCase()
        let requestBody = {}

        try {
            if (contentType.includes('application/json')) {
                const body = await request.json()
                Object.keys(body).forEach((key) => { requestBody[key.toLowerCase()] = body[key] })
            } else if (contentType.includes('application/x-www-form-urlencoded')) {
                const formData = await request.formData()
                formData.forEach((value, key) => { requestBody[key.toLowerCase()] = value })
            } else {
                searchParams.forEach((value, key) => { requestBody[key.toLowerCase()] = value })
            }
        } catch (error) {
            return new Response(JSON.stringify({
                'code': 400,
                'message': `request bind failed: ${error}`,
                'timestamp': util.getTimestamp(),
            }), {
                status: 400,
                headers: {
                    'content-type': 'application/json',
                }
            })
        }

        return handler.register(requestBody)
    })
    .all('/register/:key/*', (request, { handler }) => {
        return handler.registerCheck(request.params.key)
    })
    .all('/ping', (request, { handler, searchParams }) => {
        return handler.ping(searchParams)
    })
    .all('/healthz', (request, { handler, searchParams }) => {
        return handler.healthz(searchParams)
    })
    .all('/info', middleware.basicAuth, (request, { handler, searchParams }) => {
        return handler.info(searchParams)
    })
    .all('/mcp', middleware.basicAuth, (request, { handler }) => {
        return handler.mcp(request, undefined)
    })
    .all('/mcp/:sessionId/*', middleware.basicAuth, (request, { handler }) => {
        return handler.mcp(request, request.params.sessionId)
    })
    .all('/push', middleware.basicAuth, (request, { handler, realPathname, searchParams }) => {
        return handler.handlePush(request, realPathname, searchParams)
    })
    .all('/:device_key', middleware.basicAuth, (request, { handler, realPathname, searchParams }) => {
        return handler.handlePush(request, realPathname, searchParams)
    })
    .all('/:device_key/:body', middleware.basicAuth, (request, { handler, realPathname, searchParams }) => {
        return handler.handlePush(request, realPathname, searchParams)
    })
    .all('/:device_key/:title/:body', middleware.basicAuth, (request, { handler, realPathname, searchParams }) => {
        return handler.handlePush(request, realPathname, searchParams)
    })
    .all('/:device_key/:title/:subtitle/:body', middleware.basicAuth, (request, { handler, realPathname, searchParams }) => {
        return handler.handlePush(request, realPathname, searchParams)
    })
    .all('*', (request, { realPathname }) => {
        return new Response(JSON.stringify({
            'code': 404,
            'message': `Cannot ${request.method} ${realPathname}`,
            'timestamp': util.getTimestamp(),
        }), {
            status: 404,
            headers: {
                'content-type': 'application/json',
            }
        })
    })

async function handleRequest(request, env, ctx) {
    const allowNewDevice = env.ALLOW_NEW_DEVICE !== undefined ? (env.ALLOW_NEW_DEVICE === 'false' ? false : Boolean(env.ALLOW_NEW_DEVICE)) : true
    const allowQueryNums = env.ALLOW_QUERY_NUMS !== undefined ? (env.ALLOW_QUERY_NUMS === 'false' ? false : Boolean(env.ALLOW_QUERY_NUMS)) : true
    const rootPath = env.ROOT_PATH || '/'
    const basicAuth = env.BASIC_AUTH

    const db = new Database(env)
    ctx.waitUntil(db.cleanupExpiredSessions())

    const { searchParams, pathname } = new URL(request.url)
    const handler = new Handler(db, { allowNewDevice, allowQueryNums })
    const realPathname = pathname.replace(new RegExp('^' + rootPath.replace(/\/+$/, '').replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&') + '(?=/|$)'), '') || '/'

    let routedRequest = request
    if (realPathname !== pathname) {
        const routedUrl = new URL(request.url)
        routedUrl.pathname = realPathname
        routedRequest = new Request(routedUrl, request)
    }

    return router.fetch(routedRequest, {
        handler,
        basicAuth,
        realPathname,
        searchParams,
    })
}

class Handler {
    constructor(db, options) {
        this.version = 'v2.3.7'
        this.build = '2027-01-01 01:11:21'
        this.arch = 'js'
        this.commit = '10557e0d9cfaa43277066099ae23234bcb2b831e'
        this.allowNewDevice = options.allowNewDevice
        this.allowQueryNums = options.allowQueryNums

        this.register = async (parameters) => {
            const deviceToken = parameters.device_token || parameters.devicetoken
            let key = parameters.device_key || parameters.key
            const deviceType = (parameters.device_type || 'ios').toLowerCase()

            if (!deviceToken) {
                return new Response(JSON.stringify({
                    'code': 400,
                    'message': 'device token is empty',
                    'timestamp': util.getTimestamp(),
                }), {
                    status: 400,
                    headers: {
                        'content-type': 'application/json',
                    }
                })
            }

            if (deviceToken.length > 160) {
                return new Response(JSON.stringify({
                    'code': 400,
                    'message': 'device token is invalid',
                    'timestamp': util.getTimestamp(),
                }), {
                    status: 400,
                    headers: {
                        'content-type': 'application/json',
                    }
                })
            }

            if (deviceType !== 'ios' && deviceType !== 'watchos') {
                return new Response(JSON.stringify({
                    'code': 400,
                    'message': `invalid device type: ${parameters.device_type}`,
                    'timestamp': util.getTimestamp(),
                }), {
                    status: 400,
                    headers: {
                        'content-type': 'application/json'
                    }
                })
            }

            if (!(key && await db.deviceTokenByKey(key) != undefined)) {
                if (this.allowNewDevice) {
                    key = await util.newShortUUID()
                } else {
                    return new Response(JSON.stringify({
                        'code': 500,
                        'message': 'device registration failed: register disabled',
                    }), {
                        status: 500,
                        headers: {
                            'content-type': 'application/json',
                        }
                    })
                }
            }

            await db.saveDeviceTokenByKey(key, deviceToken, deviceType)

            return new Response(JSON.stringify({
                'code': 200,
                'message': 'success',
                'timestamp': util.getTimestamp(),
                'data': {
                    'key': key,
                    'device_key': key,
                    'device_token': deviceToken,
                    'device_type': deviceType,
                },
            }), {
                status: 200,
                headers: {
                    'content-type': 'application/json',
                }
            })
        }

        this.registerCheck = async (parameters) => {
            if (!parameters) {
                return new Response(JSON.stringify({
                    'code': 400,
                    'message': 'device key is empty',
                    'timestamp': util.getTimestamp(),
                }), {
                    status: 400,
                    headers: {
                        'content-type': 'application/json'
                    }
                })
            }

            const deviceInfo = await db.deviceTokenByKey(parameters)
            
            if (deviceInfo === undefined) {
                return new Response(JSON.stringify({
                    'code': 400,
                    'message': `failed to get [${parameters}] device token from database`,
                    'timestamp': util.getTimestamp(),
                }), {
                    status: 400,
                    headers: {
                        'content-type': 'application/json',
                    }
                })
            }

            if (!deviceInfo.token) {
                return new Response(JSON.stringify({
                    'code': 400,
                    'message': 'device token invalid',
                    'timestamp': util.getTimestamp(),
                }), {
                    status: 400,
                    headers: {
                        'content-type': 'application/json',
                    }
                })
            }

            return new Response(JSON.stringify({
                'code': 200,
                'message': 'success',
                'timestamp': util.getTimestamp(),
            }), {
                status: 200,
                headers: { 'content-type': 'application/json' }
            })
        }

        this.ping = async (parameters) => {
            return new Response(JSON.stringify({
                'code': 200,
                'message': 'pong',
                'timestamp': util.getTimestamp(),
            }), {
                status: 200,
                headers: {
                    'content-type': 'application/json',
                }
            })
        }

        this.healthz = async (parameters) => {
            return new Response('ok', {
                status: 200,
                headers: {
                    'content-type': 'text/plain',
                }
            })
        }

        this.info = async (parameters) => {
            if (this.allowQueryNums) {
                this.devices = await db.countAll()
            }

            return new Response(JSON.stringify({
                'version': this.version,
                'build': this.build,
                'arch': this.arch,
                'commit': this.commit,
                'devices': this.devices,
            }), {
                status: 200,
                headers: {
                    'content-type': 'application/json',
                }
            })
        }

        this.push = async (parameters) => {
            const deviceInfo = await db.deviceTokenByKey(parameters.device_key)

            if (deviceInfo === undefined) {
                return new Response(JSON.stringify({
                    'code': 400,
                    'message': `failed to get device token: failed to get [${parameters.device_key}] device token from database`,
                    'timestamp': util.getTimestamp(),
                }), {
                    status: 400,
                    headers: {
                        'content-type': 'application/json',
                    }
                })
            }

            if (!deviceInfo.token) {
                return new Response(JSON.stringify({
                    'code': 400,
                    'message': 'failed to get device token: device token invalid',
                    'timestamp': util.getTimestamp(),
                }), {
                    status: 400,
                    headers: {
                        'content-type': 'application/json',
                    }
                })
            }

            const title = parameters.title || undefined
            const subtitle = parameters.subtitle || undefined
            const body = parameters.body || undefined

            let sound = parameters.sound || undefined
            if (sound) {
                if (!sound.endsWith('.caf')) {
                    sound += '.caf'
                }
            } else {
                sound = '1107'
            }

            const group = parameters.group || undefined
            const call = parameters.call || undefined
            const isArchive = parameters.isarchive || undefined
            const icon = parameters.icon || undefined
            const ciphertext = parameters.ciphertext || undefined
            const level = parameters.level || undefined
            const volume = parameters.volume || undefined
            const url = parameters.url || undefined
            const image = parameters.image || undefined
            const copy = parameters.copy || undefined
            const badge = parameters.badge?.toString()
            const autoCopy = parameters.autocopy || undefined
            const action = parameters.action || undefined
            const iv = parameters.iv || undefined
            const id = parameters.id || undefined
            const _delete = parameters.delete || undefined
            const markdown = parameters.markdown || undefined
            const ttl = parameters.ttl || undefined
            const soundUrl = parameters.soundurl || undefined

            // https://developer.apple.com/documentation/usernotifications/generating-a-remote-notification
            const aps = {
                'aps': (_delete) ? {
                    'content-available': 1,
                    'mutable-content': 1,
                } : {
                    'alert': {
                        'title': title,
                        'subtitle': subtitle,
                        'body': (!title && !subtitle && !body) ? 'Empty Message' : body,
                        'launch-image': undefined,
                        'title-loc-key': undefined,
                        'title-loc-args': undefined,
                        'subtitle-loc-key': undefined,
                        'subtitle-loc-args': undefined,
                        'loc-key': undefined,
                        'loc-args': undefined,
                    },
                    'badge': undefined,
                    'sound': sound,
                    'thread-id': group,
                    'category': 'myNotificationCategory',
                    'content-available': undefined,
                    'mutable-content': 1,
                    'target-content-id': undefined,
                    'interruption-level': undefined,
                    'relevance-score': undefined,
                    'filter-criteria': undefined,
                    'stale-date': undefined,
                    'content-state': undefined,
                    'timestamp': undefined,
                    'event': undefined,
                    'dimissal-date': undefined,
                    'attributes-type': undefined,
                    'attributes': undefined,
                },
                // ExtParams
                'group': group,
                'call': call,
                'isarchive': isArchive,
                'icon': icon,
                'ciphertext': ciphertext,
                'level': level,
                'volume': volume,
                'url': url,
                'copy': copy,
                'badge': badge,
                'autocopy': autoCopy,
                'action': action,
                'iv': iv,
                'image': image,
                'id': id,
                'delete': _delete,
                'markdown': markdown,
                'ttl': ttl,
                'soundUrl': soundUrl,
            }

            const apns = new APNs(db)

            const headers = {
                'apns-topic':  (deviceInfo.type === 'watchos') ? apns.WATCH_TOPIC : apns.TOPIC,
                'apns-id': undefined,
                'apns-collapse-id': id,
                'apns-priority': undefined,
                'apns-expiration': undefined,
                'apns-push-type': (_delete) ? 'background' : 'alert',
            }
            
            const response = await apns.push(deviceInfo.token, headers, aps)

            if (response.status === 200) {
                return new Response(JSON.stringify({
                    'code': 200,
                    'message': 'success',
                    'timestamp': util.getTimestamp(),
                }), {
                    status: 200,
                    headers: {
                        'content-type': 'application/json',
                    }
                })
            } else {
                let message
                const responseText = await response.text()

                try {
                    message = JSON.parse(responseText).reason
                } catch (err) {
                    message = responseText
                }

                if ((response.status === 410) || ((response.status === 400) && (message.includes('BadDeviceToken')))) {
                    await db.saveDeviceTokenByKey(parameters.device_key, '', deviceInfo.type)
                }

                return new Response(JSON.stringify({
                    'code': response.status,
                    'message': `push failed: ${message}`,
                    'timestamp': util.getTimestamp(),
                }), {
                    status: response.status,
                    headers: {
                        'content-type': 'application/json',
                    }
                })
            }
        }

        this.handlePush = async (request, realPathname, searchParams) => {
            const contentType = request.headers.get('content-type') || ''
            let requestBody = {}

            try {
                if (contentType.includes('application/json')) {
                    const body = await request.json()
                    Object.keys(body).forEach((key) => { requestBody[key.toLowerCase()] = body[key] })
                } else if (contentType.includes('application/x-www-form-urlencoded')) {
                    const formData = await request.formData()
                    formData.forEach((value, key) => { requestBody[key.toLowerCase()] = value })
                } else {
                    searchParams.forEach((value, key) => { requestBody[key.toLowerCase()] = value })

                    try {
                        for (const field of ['title', 'subtitle', 'body']) {
                            if (request.params[field] !== undefined) {
                                requestBody[field] = decodeURIComponent(request.params[field].replaceAll('+', '%20'))
                            }
                        }
                    } catch (error) {
                        return new Response(JSON.stringify({
                            'code': 500,
                            'message': `url path parse failed: ${error}`,
                            'timestamp': util.getTimestamp(),
                        }), {
                            status: 500,
                            headers: {
                                'content-type': 'application/json',
                            }
                        })
                    }

                    if (!request.params.device_key && realPathname !== '/push') {
                        requestBody.device_key = 'push'
                    }
                }

                if (requestBody.device_keys && typeof requestBody.device_keys === 'string') {
                    if (requestBody.device_keys.startsWith('[') || requestBody.device_keys.endsWith(']')) {
                        requestBody.device_keys = JSON.parse(requestBody.device_keys)
                    } else {
                        requestBody.device_keys = requestBody.device_keys.trim().split(',').map((item) => { return item.replace(/['"]/g, '').trim() })
                    }

                    if (typeof requestBody.device_keys === 'string') {
                        requestBody.device_keys = [requestBody.device_keys]
                    }
                }
            } catch (error) {
                return new Response(JSON.stringify({
                    'code': 400,
                    'message': `request bind failed: ${error}`,
                    'timestamp': util.getTimestamp(),
                }), {
                    status: 400,
                    headers: {
                        'content-type': 'application/json',
                    }
                })
            }

            if (requestBody.device_keys && requestBody.device_keys.length > 0) {
                return new Response(JSON.stringify({
                    'code': 200,
                    'message': 'success',
                    'data': await Promise.all(requestBody.device_keys.map(async (device_key) => {
                        if (!device_key) {
                            return {
                                code: 400,
                                message: 'device key is empty',
                                device_key,
                            }
                        }

                        const response = await this.push({ ...requestBody, device_key })
                        const responseBody = await response.json()
                        return {
                            code: response.status,
                            message: responseBody.message,
                            device_key,
                        }
                    })),
                    'timestamp': util.getTimestamp(),
                }), {
                    status: 200,
                    headers: {
                        'content-type': 'application/json',
                    }
                })
            }

            if (request.params.device_key) {
                requestBody.device_key = request.params.device_key
            }

            if (!requestBody.device_key) {
                return new Response(JSON.stringify({
                    'code': 400,
                    'message': 'device key is empty',
                    'timestamp': util.getTimestamp(),
                }), {
                    status: 400,
                    headers: {
                        'content-type': 'application/json',
                    }
                })
            }

            return this.push(requestBody)
        }

        this.mcp = async (request, deviceKey) => {
            if (request.method === 'DELETE') {
                const sessionId = request.headers.get('mcp-session-id')
                if (sessionId) {
                    await db.deleteSessionBySessionID(sessionId)
                }
                return new Response(null, {
                    status: 200
                })
            }

            if (request.method !== 'POST') {
                return new Response(null, {
                    status: 405,
                    headers: { 'Allow': 'POST, DELETE' },
                })
            }

            let body = {}
            try {
                body = await request.json()
            } catch (err) {
                return new Response(JSON.stringify({
                    'jsonrpc': '2.0',
                    'id': null,
                    'error': {
                        'code': -32700,
                        'message': 'request body is not valid json',
                    }
                }), {
                    status: 200,
                    headers: {
                        'content-type': 'application/json',
                    }
                })
            }

            const {
                jsonrpc,
                id,
                method,
                params,
            } = body

            if (jsonrpc !== '2.0') {
                return new Response(JSON.stringify({
                    'jsonrpc': '2.0',
                    'id': id || null,
                    'error': {
                        'code': -32600,
                        'message': 'Invalid Request',
                    }
                }), {
                    status: 200,
                    headers: {
                        'content-type': 'application/json',
                    }
                })
            }

            switch (method) {
                case 'initialize': {
                    const sessionId = await util.newMCPSessionUUID()
                    await db.saveSessionBySessionID(sessionId, deviceKey, true, null)

                    return new Response(JSON.stringify({
                        'jsonrpc': '2.0',
                        'id': id,
                        'result': {
                            'protocolVersion': '2025-03-26',
                            'capabilities': {
                                'tools': {
                                    'listChanged': true,
                                },
                            },
                            'serverInfo': {
                               'name': deviceKey ? 'Bark MCP Server (Specific)' : 'Bark MCP Server',
                                'version': this.version,
                            },
                        }
                    }), {
                        status: 200,
                        headers: {
                            'content-type': 'application/json',
                            'mcp-session-id': sessionId,
                        }
                    })
                }
                case 'notifications/initialized': {
                    const sessionId = request.headers.get('mcp-session-id')
                    const session = await db.sessionBySessionID(sessionId)
                    
                    if (!session) {
                        return new Response(null, {
                            status: 400
                        })
                    }
                    
                    await db.saveSessionBySessionID(session.id, session.device_key, true, undefined)

                    return new Response(null, {
                        status: 202
                    })
                }
                case 'tools/list': {
                    const sessionId = request.headers.get('mcp-session-id')
                    const session = await db.sessionBySessionID(sessionId)
                    
                    if (!session) {
                        return new Response('Invalid session ID', {
                            status: 400,
                            headers: {
                                'content-type': 'text/plain',
                            }
                        })
                    }

                    await db.saveSessionBySessionID(session.id, session.device_key, true, undefined)

                    const sessionDeviceKey = session.device_key
                    const required = sessionDeviceKey ? [] : ['device_key']

                    const properties = {
                        'title':        { 'type': 'string', 'description': 'Notification title' },
                        'subtitle':     { 'type': 'string', 'description': 'Notification subtitle' },
                        'body':         { 'type': 'string', 'description': 'Notification content' },
                        'markdown':     { 'type': 'string', 'description': 'Markdown content, overrides body' },
                        'level':        { 'type': 'string', 'description': 'Notification level', 'enum': ['critical', 'active', 'timeSensitive', 'passive'] },
                        'volume':       { 'type': 'number', 'description': 'Alert volume (0–10)', 'minimum': 0, 'maximum': 10, 'default': 5 },
                        'badge':        { 'type': 'number', 'description': 'Badge number' },
                        'call':         { 'type': 'string', 'description': "Set to '1' to repeat ringtone" },
                        'sound':        { 'type': 'string', 'description': 'Notification sound name' },
                        'icon':         { 'type': 'string', 'description': 'Notification icon URL' },
                        'image':        { 'type': 'string', 'description': 'Notification image URL' },
                        'group':        { 'type': 'string', 'description': 'Notification group' },
                        'isArchive':    { 'type': 'string', 'description': "Set to '1' to archive, other value to skip" },
                        'ttl':          { 'type': 'number', 'description': 'Time to live in seconds for archived messages; expired items are automatically deleted' },
                        'url':          { 'type': 'string', 'description': 'Click action URL' },
                        'copy':         { 'type': 'string', 'description': 'Text to copy on copy action' },
                        'device_key': sessionDeviceKey ? undefined : { 'type': 'string', 'description': 'Device key' },
                    }

                    return new Response(JSON.stringify({
                        'jsonrpc': '2.0',
                        'id': id,
                        'result': {
                            'tools': [
                                {   
                                    'annotations': {
                                        'readOnlyHint': false,
                                        'destructiveHint': true,
                                        'idempotentHint': false,
                                        'openWorldHint': true
                                    },
                                    'name': 'notify',
                                    'description': 'Send a notification to a device via Bark',
                                    'inputSchema': {
                                        'type': 'object',
                                        'properties': properties,
                                        ...(required.length > 0 ? { required } : {})
                                    },
                                },
                            ]
                        }
                    }), {
                        status: 200,
                        headers: {
                            'content-type': 'application/json',
                        }
                    })
                }
                case 'tools/call': {
                    const sessionId = request.headers.get('mcp-session-id')
                    const session = await db.sessionBySessionID(sessionId)
                    
                    if (!session) {
                        return new Response('Invalid session ID', {
                            status: 400,
                            headers: {
                                'content-type': 'text/plain',
                            }
                        })
                    }

                    await db.saveSessionBySessionID(session.id, session.device_key, true, undefined)

                    const { name, arguments: args = {} } = params || {}

                    if (name !== 'notify') {
                        return new Response(JSON.stringify({
                            'jsonrpc': '2.0',
                            'id': id,
                            'error': {
                                'code': -32602,
                                'message': `tool '${name}' not found: tool not found`,
                            }
                        }), {
                            status: 200,
                            headers: {
                                'content-type': 'application/json',
                            }
                        })
                    }

                    const _deviceKey = session.device_key || args.device_key || ''
                    if (!_deviceKey) {
                        return new Response(JSON.stringify({
                            'jsonrpc': '2.0',
                            'id': id,
                            'result': {
                                'content': [
                                    {
                                        'type': 'text',
                                        'text': 'device_key is required',
                                    }
                                ],
                                'isError': true,
                            }
                        }), {
                            status: 200,
                            headers: {
                                'content-type': 'application/json',
                            }
                        })
                    }
                    
                    const parameters = { ...args, 'device_key': _deviceKey }
                    const pushParams = Object.keys(parameters).reduce((obj, key) => {
                        obj[key.toLowerCase()] = parameters[key]
                        return obj
                    }, {})

                    const response = await this.push(pushParams)
                    const responseBody = await response.json()

                    if (response.status === 200) {
                        return new Response(JSON.stringify({
                            'jsonrpc': '2.0',
                            'id': id,
                            'result': {
                                'content': [
                                    {
                                        'type': 'text',
                                        'text': 'Notification sent successfully',
                                    }
                                ]
                            }
                        }), {
                            status: 200,
                            headers: {
                                'content-type': 'application/json',
                            }
                        })
                    }

                    return new Response(JSON.stringify({
                        'jsonrpc': '2.0',
                        'id': id,
                        'result': {
                            'content': [
                                {
                                    'type': 'text',
                                    'text': `Failed to send notification: ${responseBody.message}`,
                                }
                            ],
                            'isError': true,
                        }
                    }), {
                        status: 200,
                        headers: {
                            'content-type': 'application/json',
                        }
                    })

                }
                default: {
                    return new Response(JSON.stringify({
                        'jsonrpc': '2.0',
                        'id': id || null,
                        'error': {
                            'code': -32601,
                            'message': `Method not found: ${method}`,
                        }
                    }), {
                        status: 200,
                        headers: {
                            'content-type': 'application/json',
                        }
                    })
                }
            }
        }
    }
}

class APNs {
    constructor(db) {
        this.TOPIC = 'me.fin.bark'
        this.WATCH_TOPIC = 'me.fin.bark.watch'
        this.APNS_HOST_NAME = 'api.push.apple.com'

        const generateAuthToken = async () => {
            const TOKEN_KEY = `
            -----BEGIN PRIVATE KEY-----
            MIGTAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBHkwdwIBAQQg4vtC3g5L5HgKGJ2+
            T1eA0tOivREvEAY2g+juRXJkYL2gCgYIKoZIzj0DAQehRANCAASmOs3JkSyoGEWZ
            sUGxFs/4pw1rIlSV2IC19M8u3G5kq36upOwyFWj9Gi3Ejc9d3sC7+SHRqXrEAJow
            8/7tRpV+
            -----END PRIVATE KEY-----
            `

            // Parse private key
            const privateKeyPEM = TOKEN_KEY.replace('-----BEGIN PRIVATE KEY-----', '').replace('-----END PRIVATE KEY-----', '').replace(/\s/g, '')
            // Decode private key
            const privateKeyArrayBuffer = util.base64ToArrayBuffer(privateKeyPEM)
            const privateKey = await crypto.subtle.importKey('pkcs8', privateKeyArrayBuffer, { name: 'ECDSA', namedCurve: 'P-256', }, false, ['sign'])
            const TEAM_ID = '5U8LBRXG3A'
            const AUTH_KEY_ID = 'LH4T9V5U4R'
            // Generate the JWT token
            const JWT_ISSUE_TIME = util.getTimestamp()
            const JWT_HEADER = btoa(JSON.stringify({ alg: 'ES256', kid: AUTH_KEY_ID })).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
            const JWT_CLAIMS = btoa(JSON.stringify({ iss: TEAM_ID, iat: JWT_ISSUE_TIME })).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
            const JWT_HEADER_CLAIMS = JWT_HEADER + '.' + JWT_CLAIMS
            // Sign
            const jwtArray = new TextEncoder().encode(JWT_HEADER_CLAIMS)
            const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, jwtArray)
            const signatureArray = new Uint8Array(signature)
            const JWT_SIGNED_HEADER_CLAIMS = btoa(String.fromCharCode(...signatureArray)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
            const AUTHENTICATION_TOKEN = JWT_HEADER_CLAIMS + '.' + JWT_SIGNED_HEADER_CLAIMS

            return AUTHENTICATION_TOKEN
        }

        const getAuthToken = async () => {
            let authToken = await db.authorizationToken()

            if (authToken) {
                return await authToken
            }

            authToken = await generateAuthToken()
            await db.saveAuthorizationToken(authToken)

            return authToken
        }

        this.push = async (deviceToken, headers, aps) => {
            const AUTHENTICATION_TOKEN = await getAuthToken()

            return await fetch(`https://${this.APNS_HOST_NAME}/3/device/${deviceToken}`, {
                method: 'POST',
                headers: JSON.parse(JSON.stringify({
                    'apns-topic': headers['apns-topic'] || this.TOPIC,
                    'apns-id': headers['apns-id'] || undefined,
                    'apns-collapse-id': headers['apns-collapse-id'] || undefined,
                    'apns-priority': (headers['apns-priority'] > 0) ? headers['apns-priority'] : undefined,
                    'apns-expiration': headers['apns-expiration'] || util.getTimestamp() + 86400,
                    'apns-push-type': headers['apns-push-type'] || 'alert',
                    'authorization': `bearer ${AUTHENTICATION_TOKEN}`,
                    'content-type': 'application/json',
                })),
                body: JSON.stringify(aps),
            })
        }
    }
}

let cachedAuthToken = {}
let cachedDeviceInfo = {}
let cachedMCPSession = {}

class Database {
    constructor(env) {
        const db = env.database
        const isDatabaseInitialized = env.DATABASE_INITIALIZED_FLAG

        if (!isDatabaseInitialized) {
            db.exec('CREATE TABLE IF NOT EXISTS `devices` (`id` INTEGER PRIMARY KEY, `key` VARCHAR(255) NOT NULL, `token` VARCHAR(255) NOT NULL, `device_type` VARCHAR(20) DEFAULT \'ios\', `updated_at` INTEGER DEFAULT 0, UNIQUE (`key`))')
            try { db.exec('ALTER TABLE `devices` ADD COLUMN `device_type` VARCHAR(20) DEFAULT \'ios\'') } catch (error) {}
            try { db.exec('ALTER TABLE `devices` ADD COLUMN `updated_at` INTEGER DEFAULT 0') } catch (error) {}
            db.exec('CREATE TABLE IF NOT EXISTS `authorization` (`id` INTEGER PRIMARY KEY, `token` VARCHAR(255) NOT NULL, `time` VARCHAR(255) NOT NULL)')
            db.exec('CREATE TABLE IF NOT EXISTS `sessions` (`id` VARCHAR(64) PRIMARY KEY, `device_key` VARCHAR(255), `initialized` INTEGER DEFAULT 0, `created_at` INTEGER NOT NULL, `last_seen` INTEGER NOT NULL)')
        }

        this.countAll = async () => {
            const query = 'SELECT COUNT(*) as rowCount FROM `devices`'
            const result = await db.prepare(query).run()

            return (result.results[0] || { 'rowCount': -1 }).rowCount
        }

        this.deviceTokenByKey = async (key) => {
            const device_key = (key || '').replace(/[^a-zA-Z0-9]/g, '') || '_PLACE_HOLDER_'

            if (device_key && cachedDeviceInfo[device_key]) {
                return cachedDeviceInfo[device_key]
            }

            const query = 'SELECT `token`, `device_type` FROM `devices` WHERE `key` = ?'
            const result = await db.prepare(query).bind(device_key).run()

            if (result.results.length > 0) {
                const deviceInfo = {
                    'token': result.results[0].token,
                    'type': result.results[0].device_type || 'ios',
                }
                
                cachedDeviceInfo[device_key] = deviceInfo

                return deviceInfo
            }
            
            return undefined
        }

        this.saveDeviceTokenByKey = async (key, token, deviceType) => {
            const timestamp = util.getTimestamp()
            const device_token = (token || '').replace(/[^a-z0-9]/g, '') || ''
            const query = 'INSERT INTO `devices` (`key`, `token`, `device_type`, `updated_at`) VALUES (?, ?, ?, ?) ON CONFLICT(`key`) DO UPDATE SET `token` = EXCLUDED.`token`, `device_type` = EXCLUDED.`device_type`, `updated_at` = EXCLUDED.`updated_at`'
            const result = await db.prepare(query).bind(key, device_token, deviceType, timestamp).run()

            if (device_token === '') {
                delete cachedDeviceInfo[key]
            } else {
                cachedDeviceInfo[key] = {
                    'token': device_token,
                    'type': deviceType,
                }
            }

            return result
        }

        this.deleteDeviceByKey = async (key) => {
            const device_key = (key || '').replace(/[^a-zA-Z0-9]/g, '') || '_PLACE_HOLDER_'
            const query = 'DELETE FROM `devices` WHERE `key` = ?'
            const result = await db.prepare(query).bind(device_key).run()

            delete cachedDeviceInfo[device_key]

            return result
        }

        this.saveAuthorizationToken = async (token) => {
            const timestamp = util.getTimestamp()
            const query = 'INSERT INTO `authorization` (`id`, `token`, `time`) VALUES (1, ?, ?) ON CONFLICT(`id`) DO UPDATE SET `token` = EXCLUDED.`token`,`time` = EXCLUDED.`time`'
            const result = await db.prepare(query).bind(token, timestamp).run()

            cachedAuthToken = {
                'token': token,
                'timestamp': timestamp,
            }

            return result
        }

        this.authorizationToken = async () => {
            const timestamp = util.getTimestamp()
            if (cachedAuthToken && (timestamp - cachedAuthToken.timestamp < 3000)) {
                return cachedAuthToken.token
            }

            const query = 'SELECT `token`, `time` FROM `authorization` WHERE `id` = 1'
            const result = await db.prepare(query).run()

            if (result.results.length > 0) {
                const tokenTime = parseInt(result.results[0].time)

                if (timestamp - tokenTime <= 3000) {
                    cachedAuthToken = {
                        'token': result.results[0].token,
                        'timestamp': tokenTime,
                    }

                    return result.results[0].token
                }
            }

            return undefined
        }

        this.sessionBySessionID = async (sessionId) => {
            const timestamp = util.getTimestamp()

            if (sessionId && cachedMCPSession[sessionId]) {
                const session = cachedMCPSession[sessionId]
                if (session.last_seen > timestamp - 3600 && session.created_at > timestamp - 86400) {
                    return session
                } else {
                    delete cachedMCPSession[sessionId]
                }
            }

            if (!sessionId) { return undefined }

            const query = 'SELECT `id`, `device_key`, `initialized`, `created_at`, `last_seen` FROM `sessions` WHERE `id` = ? AND `last_seen` > ? AND `created_at` > ?'
            const result = await db.prepare(query).bind(sessionId, timestamp - 3600, timestamp - 86400).run()

            if (result.results.length > 0) {
                cachedMCPSession[sessionId] = result.results[0]

                return result.results[0]
            }

            return undefined
        }

        this.saveSessionBySessionID = async (sessionId, deviceKey, initialized, lastSeen) => {
            const timestamp = util.getTimestamp()
            const query = 'INSERT INTO `sessions` (`id`, `device_key`, `initialized`, `created_at`, `last_seen`) VALUES (?, ?, ?, ?, ?) ON CONFLICT(`id`) DO UPDATE SET `initialized` = EXCLUDED.`initialized`, `last_seen` = EXCLUDED.`last_seen`'
            const result = await db.prepare(query).bind(sessionId, deviceKey || null, initialized ? 1 : 0, timestamp, lastSeen ?? timestamp).run()

            if (cachedMCPSession[sessionId]) {
                cachedMCPSession[sessionId].initialized = initialized ? 1 : 0
                cachedMCPSession[sessionId].last_seen = lastSeen ?? timestamp
            } else {
                cachedMCPSession[sessionId] = {
                    'id': sessionId,
                    'device_key': deviceKey || null,
                    'initialized': initialized ? 1 : 0,
                    'created_at': timestamp,
                    'last_seen': lastSeen ?? timestamp,
                }
            }

            return result
        }

        this.deleteSessionBySessionID = async (sessionId) => {
            const query = 'DELETE FROM `sessions` WHERE `id` = ?'
            const result = await db.prepare(query).bind(sessionId).run()

            delete cachedMCPSession[sessionId]

            return result
        }

        this.cleanupExpiredSessions = async () => {
            const timestamp = util.getTimestamp()

            const query = 'DELETE FROM `sessions` WHERE `last_seen` < ? OR `created_at` < ?'
            const result = await db.prepare(query).bind(timestamp - 3600, timestamp - 86400).run()

            for (const id in cachedMCPSession) {
                const session = cachedMCPSession[id]
                if (session.last_seen < timestamp - 3600 || session.created_at < timestamp - 86400) {
                    delete cachedMCPSession[id]
                }
            }

            return result
        }
    }
}

class Util {
    constructor() {
        this.getTimestamp = () => {
            return Math.floor(Date.now() / 1000)
        }

        this.base64ToArrayBuffer = (base64) => {
            const binaryString = atob(base64)
            const length = binaryString.length
            const buffer = new Uint8Array(length)
            for (let i = 0; i < length; i++) {
                buffer[i] = binaryString.charCodeAt(i)
            }
            return buffer
        }

        this.newShortUUID = async () => {
            const uuid = crypto.randomUUID()
            const hashBuffer = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(uuid))
            const hashArray = Array.from(new Uint8Array(hashBuffer))

            return btoa(String.fromCharCode(...hashArray)).replace(/[^a-zA-Z0-9]|[lIO01]/g, '').slice(0, 22)
        }

        this.newMCPSessionUUID = async () => {
            const uuid = crypto.randomUUID()
            
            return `mcp-session-${uuid}`
        }

        const constantTimeCompare = (a, b) => {
            if (typeof a !== 'string' || typeof b !== 'string') { return false }
            if (a.length !== b.length) { return false }
            let result = 0
            for (let i = 0; i < a.length; i++) {
                result |= a.charCodeAt(i) ^ b.charCodeAt(i)
            }
            return result === 0
        }

        this.validateBasicAuth = (request, basicAuth) => {
            if (basicAuth) {
                const authHeader = request.headers.get('Authorization')
                if (typeof authHeader !== 'string' || !authHeader.startsWith('Basic ')) { return false }
                const received = authHeader.slice(6) // Remove 'Basic ' prefix
                const expected = btoa(`${basicAuth}`)
                return constantTimeCompare(received, expected)
            }
            return true
        }
    }
}

const util = new Util()
